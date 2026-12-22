//! Schedules Direct local-DB EPG source for the desktop shell — direct,
//! read-only access to the SQLite database written by
//! `tv_grab_zz_sdjson_sqlite` (usually `~/.xmltv/SchedulesDirect.DB`).
//!
//! Why direct (design decision 2026-09-26): Schedules Direct data is
//! account-scoped — every end user needs their own SD account and their own
//! local capture. Reading the user's own DB in place keeps the data local
//! to the account holder (no copy through MariaDB/prod), needs no import
//! step (the grab IS the refresh — WAL mode lets us read while it writes),
//! and skips duplicating ~60k airings into the shell store. The CLI stays
//! `tv_grab_zz_sdjson_sqlite`; this module only ever opens the DB with
//! `SQLITE_OPEN_READ_ONLY`.
//!
//! Schema (SchedulesDirect.DB, verified 2026-09-26):
//!   lineups(lineup, name, location, transport, ...)   e.g. USA-OTA-85345
//!   channels(lineup, station, channum, details JSON)  channum = "8.1"
//!   stations(station, details JSON {callsign, name, ...})
//!   schedules(station, day, starttime, duration, program)
//!             — starttime is UTC wall time (SD's native encoding; pinned
//!               by on-air titles 2026-10-06: KTVK "News at 5pm" sits at
//!               00:00Z, "News at Noon" at 19:00Z, KPNX/KNXV primetime
//!               dramas at 02:00–04:00Z — 19:00–21:00 MST). An earlier
//!               "local wall time" pin here was wrong: rows EXIST at
//!               19:00/20:00 in any encoding (noon local), which fooled the
//!               first pass and displayed every show 7 h late. duration is
//!               seconds.
//!   programs(program, details JSON {titles[].title120,
//!             descriptions.description1000[].description,
//!             contentRating[].code (USA preferred), genres[]})
//!
//! Timezone: starttime is already UTC — SQLite's `unixepoch()` treats a
//! suffix-less time string as UTC and returns exact integer seconds, so
//! the epoch conversion is machine-TZ-independent (and free of the 1 s
//! truncation a bare julianday() CAST produces). We anchor everything to a
//! single UTC "now" read so offsets are internally consistent.

use rusqlite::OpenFlags;
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;

/// Default capture location of tv_grab_zz_sdjson_sqlite.
pub fn default_db_path() -> PathBuf {
    default_db_path_from_home(xmltv_home_dir())
}

/// The capture DB under `<home>/.xmltv` — split out so the tested shape is
/// pinned: the xmltv capture DIRECTORY (what the grabber creates) joined
/// with the capture DB FILENAME the grabber writes.
fn default_db_path_from_home(home: String) -> PathBuf {
    PathBuf::from(home)
        .join(".xmltv")
        .join("SchedulesDirect.DB")
}

/// The home directory the xmltv capture lives under. On Windows the process
/// environment usually has NO `HOME` at all (Git Bash sets it; Strawberry
/// Perl scripts and double-clicked GUI apps don't), so fall back to
/// `USERPROFILE` — the home Strawberry Perl resolves `~` to, where the
/// grabber writes `~/.xmltv`. Pure tail for the pinned test.
fn xmltv_home_dir() -> String {
    sd_home_dir(
        std::env::var("HOME").ok(),
        std::env::var("USERPROFILE").ok(),
    )
}

fn sd_home_dir(home: Option<String>, userprofile: Option<String>) -> String {
    // Filter CANDIDATES, not the outcome: Some("") must fall THROUGH to
    // USERPROFILE rather than hijack it (Option::or keeps the first Some,
    // empty strings included).
    let usable = |s: &String| !s.trim().is_empty();
    home.filter(usable)
        .or_else(|| userprofile.filter(usable))
        .unwrap_or_else(|| ".".into())
}

/// Readiness of the local Schedules Direct capture.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdEpgStatus {
    pub available: bool,
    pub db_path: String,
    /// Lineups captured in the DB (name + location + channel count).
    pub lineups: Vec<SdLineupInfo>,
    /// Stations with guide rows in the selected lineup (when one is chosen).
    pub stations: usize,
    /// Latest schedule day present (YYYY-MM-DD), when available.
    pub last_day: Option<String>,
    /// Latest lineup `downloaded` stamp ("YYYY-MM-DD HH:MM:SS", UTC) —
    /// when the grab last refreshed this capture. The file mtime also
    /// moves when the grab merely opens/locks the DB, so this column is
    /// the honest signal.
    pub last_downloaded: Option<String>,
    /// How old `last_downloaded` is, in days (rounded down). Small =
    /// fresh; large = the grab stopped running (or the account lapsed).
    pub age_days: Option<i64>,
    pub error: Option<String>,
}

/// One lineup found in the capture.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdLineupInfo {
    pub lineup: String,
    pub name: Option<String>,
    pub location: Option<String>,
    pub transport: Option<String>,
    pub channels: usize,
}

/// One channel's guide rows (same shape as `epg::EpgChannelGuide`, so the
/// UI renders both sources with one component).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgChannelGuide {
    /// Virtual channel number from the lineup ("8.1") — sorts naturally.
    pub vchannel: String,
    /// Station callsign ("KAETDT") — the join key users recognize.
    pub short_name: String,
    /// Minted mapping id `<CALLSIGN>.<cc>@SD` (the numeric SD station key as
    /// fallback when the record carries no callsign). Matches what
    /// `sd_epg_stations` hands the mapping picker, so mappings saved from the
    /// picker join to their guide rows in the viewer (sd-broadcast-channels).
    pub station_id: String,
    /// Display name from the station record.
    pub display_name: String,
    pub events: Vec<EpgEventRow>,
}

/// One guide row. `start_offset_seconds`/`end_offset_seconds` are relative
/// to the fetch moment (negative = already running) — SD start times are
/// UTC wall time and convert to epoch directly, so these are real.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgEventRow {
    pub title: String,
    pub description: Option<String>,
    pub rating: Option<String>,
    pub start_offset_seconds: i64,
    pub end_offset_seconds: i64,
    /// SD programID ("EP012345678901"/"SH…"/"MV…") of the airing's program —
    /// the join key for the artwork sidecar (~/.xmltv/SD-artwork/<id>/
    /// written by scripts/sd-fetch-artwork.py). Empty when the schedules
    /// row has no programs entry (left-joined NULL → "Program <station>" rows).
    pub program_id: Option<String>,
    /// SD `genres` joined readably, with "Movie" appended when the airing
    /// is a film — the same shape `SdGuideRow.category` carries, so the
    /// viewer's movie browser reads one field for both guide sources.
    pub category: Option<String>,
}

/// The whole lineup guide as delivered to the webview (mirrors `epg::EpgGuide`
/// minus the PSIP-specific clock fields).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdGuide {
    pub lineup: String,
    /// UTC epoch seconds at fetch time — the anchor for the offsets.
    pub now_utc_seconds: i64,
    pub channels: Vec<EpgChannelGuide>,
}

/// One station in the capture, for the station-mapping picker.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdStationInfo {
    /// Id to store in a station mapping: `<CALLSIGN>.<cc>@SD` — the iptv-org
    /// '@SD' convention the XMLTV bridge documents, so picker ids, the
    /// bridge's channel ids and the sweep's suffix resolution all agree. The
    /// country comes from the station record (see [`sd_country_suffix`]).
    pub station_id: String,
    pub callsign: String,
    pub display_name: Option<String>,
    /// Network/subchannel brand from the SD record ("ION Mystery HD",
    /// "Cozi TV") — for multicast subchannels this is often the name a
    /// viewer recognizes, more so than the parent callsign.
    pub affiliate: Option<String>,
    /// Station logo URL (SD's public S3 bucket) for visual matching.
    pub logo_url: Option<String>,
    /// Virtual channel in the lineup ("8.1") — what the user recognizes.
    pub channum: Option<String>,
    /// Broadcast facts from the lineup channel entry's details JSON
    /// ({atscMajor, atscMinor, channel, uhfVhf, ...}): the physical RF the
    /// station broadcasts on and its major/minor virtual numbers. These are
    /// what auto-mapping joins against the scan rows — e.g. a station
    /// listed as virtual 22.7 on physical RF 18 maps a scan row rf=18
    /// vchannel=22.7 even when every name differs.
    pub atsc_major: Option<i64>,
    pub atsc_minor: Option<i64>,
    pub uhf_vhf: Option<i64>,
    /// True when the station comes from an OTA lineup.
    pub ota: bool,
    /// Schedule rows present for this station (coverage signal: a station
    /// with 0 rows maps to an empty guide).
    pub schedule_rows: i64,
}

/// A capture station's country as the id suffix: `<CALLSIGN>.<cc>@SD`.
///
/// `.us` used to be HARDCODED at every mint site, which is a wrong identity
/// for a capture carrying a Canadian or Mexican lineup (`CITYDT.us@SD` for a
/// Toronto station) — no later lookup can repair a suffix that names the
/// wrong country. The station record itself says where it is
/// (`broadcaster.country`: "USA", "CAN", "Mexico" …), so the suffix follows
/// it. Anything unrecognizable falls back to `us`: the only market the
/// bundled catalog and the grabber defaults were exercised against, and a
/// two-letter code we do not know is still better than the wrong one.
pub fn sd_country_suffix(raw: Option<&str>) -> String {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return "us".to_string();
    };
    let upper = raw.to_ascii_uppercase();
    let known = match upper.as_str() {
        "USA" | "US" | "UNITED STATES" => Some("us"),
        "CAN" | "CA" | "CANADA" => Some("ca"),
        "MEX" | "MX" | "MEXICO" => Some("mx"),
        "GBR" | "GB" | "UK" | "UNITED KINGDOM" => Some("gb"),
        "AUS" | "AU" | "AUSTRALIA" => Some("au"),
        "IRL" | "IE" | "IRELAND" => Some("ie"),
        "NZL" | "NZ" | "NEW ZEALAND" => Some("nz"),
        "BRA" | "BR" | "BRAZIL" => Some("br"),
        "ARG" | "AR" | "ARGENTINA" => Some("ar"),
        _ => None,
    };
    match known {
        Some(cc) => cc.to_string(),
        None if upper.len() == 2 && upper.chars().all(|c| c.is_ascii_alphabetic()) => upper.to_ascii_lowercase(),
        None => "us".to_string(),
    }
}

/// The mapping/guide id for one capture station: `<CALLSIGN>.<cc>@SD`.
///
/// This is the id the station picker hands the mapping UI, the broadcast grid
/// renders and backups carry — the capture's own key is the numeric
/// `stations.station` in the grabber DB, which nothing outside `sd_epg`/`sd_client`
/// should need to know.
pub fn sd_station_id(callsign: &str, country: Option<&str>) -> String {
    format!("{}.{}@SD", callsign.trim(), sd_country_suffix(country))
}

/// True for any capture-station id (`KTVWDT.us@SD`, `CBCDT.ca@SD`).
///
/// The country is part of the mint, so an id is a capture id by SHAPE, not by
/// a hardcoded `.us@SD` tail — the old test let a Canadian station's mapping
/// look like a catalog id and drop out of every lookup.
pub fn is_sd_station_id(id: &str) -> bool {
    let lowered = id.trim().to_ascii_lowercase();
    let Some(head) = lowered.strip_suffix("@sd") else {
        return false;
    };
    match head.rsplit_once('.') {
        Some((callsign, cc)) => {
            !callsign.is_empty()
                && cc.len() == 2
                && cc.chars().all(|c| c.is_ascii_alphabetic())
        }
        None => false,
    }
}

/// The station's own country from its SD record (`broadcaster.country`).
fn station_country(details: &serde_json::Value) -> Option<&str> {
    details
        .get("broadcaster")
        .and_then(|b| b.get("country"))
        .and_then(|v| v.as_str())
}

/// Numeric channum sort key ("2.1" < "8.1" < "12.1" < "44.5");
/// non-numeric channums sort last.
fn channum_key(channum: Option<&str>) -> (u8, u32, u32) {
    let Some(ch) = channum else {
        return (1, 0, 0);
    };
    let mut parts = ch
        .split('.')
        .filter(|p| !p.is_empty())
        .filter_map(|p| p.parse::<u32>().ok())
        .collect::<Vec<_>>();
    parts.resize(2, 0);
    (0, parts[0], parts[1])
}

/// Stations from the capture for the mapping picker. `lineup` selects one
/// lineup; `None` takes every OTA lineup (the tuner-relevant default) and
/// falls back to all lineups when the capture holds no OTA one.
pub fn sd_epg_stations(
    lineup: Option<String>,
    db_path: Option<String>,
) -> Result<Vec<SdStationInfo>, String> {
    let path = db_path.map(PathBuf::from).unwrap_or_else(default_db_path);
    let con = open_read_only(&path)?;
    // Explicit lineup to scope to, or None for the OTA default.
    let explicit_lineup = lineup.clone().filter(|l| !l.is_empty());
    let lineup_clause = if explicit_lineup.is_some() {
        ("WHERE c.lineup = ?1", true)
    } else {
        ("WHERE c.lineup LIKE '%OTA%'", false)
    };
    let sql = format!(
        "SELECT c.lineup, c.station, c.channum, c.details, s.details, \
                (SELECT COUNT(*) FROM schedules sch WHERE sch.station = c.station), \
                CASE WHEN c.lineup LIKE '%OTA%' THEN 0 ELSE 1 END \
         FROM channels c JOIN stations s ON s.station = c.station {}",
        lineup_clause.0
    );
    let mut stmt = con.prepare(&sql).map_err(|e| e.to_string())?;
    let map_row = |r: &rusqlite::Row| -> rusqlite::Result<(
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        i64,
    )> {
        Ok((
            r.get(0)?,
            r.get(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
            r.get(5)?,
        ))
    };
    let rows = if lineup_clause.1 {
        stmt.query_map([explicit_lineup.unwrap()], map_row)
    } else {
        stmt.query_map([], map_row)
    }
    .map_err(|e| e.to_string())?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| e.to_string())?;

    let mut out: Vec<SdStationInfo> = rows
        .into_iter()
        .filter_map(
            |(_lineup, station, channum, chan_details, details, schedule_rows)| {
                let d = serde_json::from_str::<serde_json::Value>(&details).ok()?;
                let callsign = d
                    .get("callsign")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())?;
                let display_name = d
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let affiliate = d
                    .get("affiliate")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let logo_url = d
                    .get("logo")
                    .and_then(|l| l.get("URL"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                // Broadcast facts live on the lineup channel entry, not the
                // station record (a station can appear in several lineups
                // with different virtual numbers).
                let cd = chan_details
                    .as_deref()
                    .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok());
                let num = |key: &str| {
                    cd.as_ref()
                        .and_then(|c| c.get(key))
                        .and_then(|v| v.as_i64())
                };
                Some(SdStationInfo {
                    station_id: sd_station_id(&callsign, station_country(&d)),
                    callsign,
                    display_name,
                    affiliate,
                    logo_url,
                    channum: channum
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    atsc_major: num("atscMajor"),
                    atsc_minor: num("atscMinor"),
                    uhf_vhf: num("uhfVhf"),
                    ota: true,
                    schedule_rows,
                })
            },
        )
        .collect();
    // `ota` was hard-coded above; recompute per source lineup is needless
    // because the picker query is OTA-scoped by default — but an explicit
    // non-OTA lineup request must label its rows honestly.
    if let Some(l) = lineup.as_deref() {
        let ota = l.contains("OTA");
        for s in &mut out {
            s.ota = ota;
        }
    }
    // Dedup (a station can appear in several lineups): keep the first —
    // rows arrive OTA-first, then numeric-channum ordered per lineup.
    out.sort_by(|a, b| {
        channum_key(a.channum.as_deref())
            .cmp(&channum_key(b.channum.as_deref()))
            .then_with(|| a.callsign.cmp(&b.callsign))
    });
    out.dedup_by(|a, b| a.station_id == b.station_id);
    Ok(out)
}

pub(crate) fn open_read_only(path: &PathBuf) -> Result<rusqlite::Connection, String> {
    // A capture left with a HOT JOURNAL (a grab that died mid-transaction) can
    // only be read after SQLite rolls that journal back, and a READ_ONLY handle
    // cannot do it: every first query fails with "attempt to write a readonly
    // database" (bench 2026-11-06: a 1.4 GB capture beside a 321 KB upcoming
    // `-journal` made iptv_epg_availability, sd_epg_stations and
    // sd_epg_program_airing all answer 500 on /iptv and /iptv/recordings). So
    // open READ_WRITE WITHOUT create — recovery is a write the engine must be
    // allowed — and pin `query_only`, which keeps this module's promise that
    // it never changes the capture. A file we cannot write at all still opens
    // read-only, because a readable capture is better than none.
    match rusqlite::Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(con) => {
            con.pragma_update(None, "query_only", 1)
                .map_err(|e| format!("cannot pin {} read-only: {e}", path.display()))?;
            Ok(con)
        }
        Err(rw) => rusqlite::Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|ro| {
            format!(
                "cannot open {} (read-write: {rw}; read-only: {ro})",
                path.display()
            )
        }),
    }
}

/// Discover the capture: DB present? which lineups? how much data?
pub fn sd_epg_status(db_path: Option<String>) -> SdEpgStatus {
    let path = db_path.map(PathBuf::from).unwrap_or_else(default_db_path);
    let display = path.display().to_string();
    let mut status = SdEpgStatus {
        available: false,
        db_path: display.clone(),
        lineups: Vec::new(),
        stations: 0,
        last_day: None,
        last_downloaded: None,
        age_days: None,
        error: None,
    };
    if !path.exists() {
        status.error = Some(format!(
            "no Schedules Direct capture at {display} — run tv_grab_zz_sdjson_sqlite first"
        ));
        return status;
    }
    let con = match open_read_only(&path) {
        Ok(c) => c,
        Err(e) => {
            status.error = Some(e);
            return status;
        }
    };
    let q = |sql: &str| -> Result<
        Vec<(String, Option<String>, Option<String>, Option<String>, i64)>,
        String,
    > {
        let mut stmt = con.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    };
    match q("SELECT l.lineup, l.name, l.location, l.transport, \
                (SELECT COUNT(*) FROM channels c WHERE c.lineup = l.lineup) \
         FROM lineups l ORDER BY l.lineup")
    {
        Ok(rows) => {
            status.lineups = rows
                .into_iter()
                .map(
                    |(lineup, name, location, transport, channels)| SdLineupInfo {
                        lineup,
                        name,
                        location,
                        transport,
                        channels: channels as usize,
                    },
                )
                .collect();
            status.available = !status.lineups.is_empty();
        }
        Err(e) => {
            status.error = Some(format!("not a Schedules Direct DB? {e}"));
            return status;
        }
    }
    if let Ok((stations, last_day)) = con.query_row(
        "SELECT (SELECT COUNT(DISTINCT station) FROM schedules), \
                (SELECT MAX(day) FROM schedules)",
        [],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
    ) {
        status.stations = stations as usize;
        status.last_day = last_day;
    }
    // Freshness: the newest per-lineup download stamp, aged against the
    // capture's own clock (strftime('now') — UTC, same frame as the
    // column). A stale grab must be visible, not silently trusted.
    if let Ok(raw_stamp) = con.query_row("SELECT MAX(downloaded) FROM lineups", [], |r| {
        r.get::<_, Option<String>>(0)
    }) {
        // An empty string is the grabmer's "never written" shape — treat
        // it like NULL so the UI never shows a blank stamp as fresh.
        let stamp = raw_stamp
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(stamp) = stamp.as_deref() {
            if let Ok(days) = con.query_row(
                "SELECT CAST(CAST(strftime('%s','now') AS INTEGER) - \
                        CAST(strftime('%s', ?1 || ' +00:00') AS INTEGER) AS INTEGER) / 86400",
                [stamp],
                |r| r.get::<_, i64>(0),
            ) {
                status.age_days = Some(days.max(0));
            }
        }
        status.last_downloaded = stamp;
    }
    status
}

/// Fetch the guide for one lineup. All events (past + future) with
/// offsets relative to a single UTC-now anchor; the UI filters/labels.
///
/// `station_ids` (optional, `<CALLSIGN>.us@SD` shapes) restricts the read:
/// the viewer only ever joins mapped stations' rows, and a full OTA lineup
/// capture (~700 stations × 12 h of schedules) serialized the whole thing —
/// 16.8 MB over 10+ s through the LAN IPC bridge per /iptv page load
/// (2026-10-13 perf probe). Filtering trims it to a few KB and sub-second.
pub fn fetch_sd_guide(
    lineup: &str,
    db_path: Option<String>,
    station_ids: Option<&[String]>,
) -> Result<SdGuide, String> {
    let path = db_path.map(PathBuf::from).unwrap_or_else(default_db_path);
    let con = open_read_only(&path)?;
    // "Now" comes from the capture's OWN clock, not the machine's: SD
    // schedule times are pinned to when the grab RAN (the grabmer fills
    // the tables then stops). If the capture is a week old, a machine-now
    // anchor would mislabel the user's days-old guide as live; a stale
    // capture then shows negative offsets (whole guide "in the past") —
    // the honest signal that the grab needs a re-run. Falls back to the
    // machine clock only if the capture clock is unreadable.
    let now_utc: i64 = con
        .query_row("SELECT CAST(strftime('%s','now') AS INTEGER)", [], |r| {
            r.get(0)
        })
        .unwrap_or_else(|_| crate::store::now_ms() / 1000);

    // Channel identity for the lineup: station -> (channum, callsign, name).
    let mut stmt = con
        .prepare(
            "SELECT c.station, c.channum, s.details \
             FROM channels c JOIN stations s ON s.station = c.station \
             WHERE c.lineup = ?1",
        )
        .map_err(|e| e.to_string())?;
    let mut channels: Vec<(String, String, String)> = stmt
        .query_map([lineup], |r| {
            let station: String = r.get(0)?;
            let channum: Option<String> = r.get(1)?;
            let details: String = r.get(2)?;
            Ok((station, channum.unwrap_or_default(), details))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);

    // Sort by numeric virtual channel ("2.1" < "8.1" < "12.1" < "44.5").
    channels.sort_by_cached_key(|(_, channum, _)| {
        let mut parts = channum
            .split('.')
            .filter(|p| !p.is_empty())
            .filter_map(|p| p.parse::<u32>().ok())
            .collect::<Vec<_>>();
        parts.resize(2, 0);
        (parts[0], parts[1])
    });

    let mut out = Vec::with_capacity(channels.len());
    // Filtered reads (the LAN viewer only joins a handful of mapped
    // stations) also cap the schedule window: the capture accumulates
    // ~17 days, and ANY-event depth made even 70 mapped stations ship 7 MB.
    // The window reaches a week out so the upcoming-shows search sees
    // OTA airings a week deep (the widened, horizontally scrollable guide
    // never pages past ~2 days). Unfiltered calls keep full depth.
    let day_window: Option<(String, String)> = station_ids.map(|_| ()).and_then(|_| {
        match con.query_row(
            "SELECT strftime('%Y-%m-%d', ?1, 'unixepoch'), strftime('%Y-%m-%d', ?2, 'unixepoch')",
            [now_utc - 2 * 86_400, now_utc + 7 * 86_400],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ) {
            Ok(v) => Some(v),
            Err(e) => {
                eprintln!("[sd_epg] day window query failed: {e}");
                None
            }
        }
    });
    for (station, channum, details) in &channels {
        // One parse per station: the callsign, the country that names the id
        // suffix and the display name all live in the same record.
        let record = serde_json::from_str::<serde_json::Value>(details).ok();
        let text = |key: &str| -> Option<String> {
            record
                .as_ref()
                .and_then(|d| d.get(key))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        let callsign = text("callsign").unwrap_or_else(|| station.clone());
        let station_id = sd_station_id(&callsign, record.as_ref().and_then(station_country));
        // Station filter (see doc): skip stations the caller didn't demand.
        if let Some(wanted) = station_ids {
            if !wanted
                .iter()
                .any(|s| s.trim().eq_ignore_ascii_case(&station_id))
            {
                continue; // no events built → no 16 MB JSON for the LAN client
            }
        }
        let display_name = text("name").unwrap_or_else(|| callsign.clone());

        // The join: schedule -> program details JSON. starttime is UTC wall
        // time (SD's native encoding — title-anchored 2026-10-06: "News at
        // Noon" sits at 19:00Z). unixepoch() reads a suffix-less string as
        // UTC and returns exact integer seconds: machine-TZ-independent and
        // without the 1 s fp truncation of a bare julianday() CAST. The old
        // julianday(starttime,'utc') assumed LOCAL wall time and shifted
        // everything by the local offset (7 h late in Phoenix).
        let day_clause = if day_window.is_some() {
            " AND s.day BETWEEN ?2 AND ?3"
        } else {
            ""
        };
        let mut stmt = con
            .prepare(
                &format!(
                    "SELECT (SELECT group_concat(j.value, ', ') FROM json_each(p.details, '$.genres') j), COALESCE(NULLIF(json_extract(p.details, '$.entityType'), ''), NULLIF(json_extract(p.details, '$.program_type'), ''), CASE WHEN s.program LIKE 'MV%' THEN 'movie' END), COALESCE(json_extract(p.details, '$.titles[0].title120'), 'Program ' || s.program), \
                        json_extract(p.details, '$.descriptions.description1000[0].description'), \
                        json_extract(p.details, '$.descriptions.description100[0].description'), \
                        (SELECT json_extract(j.value, '$.code') FROM json_each(p.details, '$.contentRating') j \
                          WHERE json_extract(j.value, '$.country') = 'USA' LIMIT 1), \
                        unixepoch(s.starttime), \
                        unixepoch(s.starttime) + s.duration, \
                        s.program \
                 FROM schedules s LEFT JOIN programs p ON p.program = s.program \
                 WHERE s.station = ?1{} \
                 ORDER BY s.starttime",
                    day_clause
                ),
            )
            .map_err(|e| e.to_string())?;
        let mut events = Vec::new();
        let mut rows = if let Some((min_day, max_day)) = &day_window {
            stmt.query(rusqlite::params![station, min_day, max_day])
        } else {
            stmt.query([station])
        }
        .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let title: String = row.get(2).map_err(|e| e.to_string())?;
            let desc1000: Option<String> = row.get(3).map_err(|e| e.to_string())?;
            let desc100: Option<String> = row.get(4).map_err(|e| e.to_string())?;
            let rating: Option<String> = row.get(5).map_err(|e| e.to_string())?;
            let start_utc: i64 = row.get(6).map_err(|e| e.to_string())?;
            let end_utc: i64 = row.get(7).map_err(|e| e.to_string())?;
            let program_id: Option<String> = row.get(8).map_err(|e| e.to_string())?;
            // The two LEADING select columns: the joined genres and the
            // airing's entity type (the movie marker reads from them).
            let genres: Option<String> = row.get(0).map_err(|e| e.to_string())?;
            let entity_type: Option<String> = row.get(1).map_err(|e| e.to_string())?;
            // "Program <station>" synthetic titles have no real program —
            // suppress an empty id so the frontend skips the artwork lookup.
            let program_id = program_id.filter(|p| !p.is_empty());
            events.push(EpgEventRow {
                category: guide_category(genres, entity_type.as_deref()),
                title,
                description: desc1000.or(desc100),
                rating,
                start_offset_seconds: start_utc - now_utc,
                end_offset_seconds: end_utc - now_utc,
                program_id,
            });
        }
        out.push(EpgChannelGuide {
            vchannel: channum.clone(),
            short_name: callsign.clone(),
            // Mint the picker-compatible id (`<CALLSIGN>.<cc>@SD`) — mappings
            // saved from the picker store that shape, and the viewer joins
            // guide channels to mappings by it. Raw numeric SD keys here
            // made every SD-mapped broadcast row vanish from the grid.
            station_id,
            display_name,
            events,
        });
    }

    Ok(SdGuide {
        lineup: lineup.to_string(),
        now_utc_seconds: now_utc,
        channels: out,
    })
}

// ---------------------------------------------------------------------------
// The streaming lineup: guide source for the IPTV catalog's stations
// ---------------------------------------------------------------------------

/// One channel of the capture's streaming lineup.
#[derive(Debug, Clone)]
pub struct SdIptvChannel {
    /// Virtual channel string from the lineup ("1233" on `USA-AMZPV-X`).
    pub vchannel: String,
    /// SD station key — the `schedules`/`stations` join key.
    pub station: String,
    pub callsign: String,
    /// Station display name ("Cinemax Hits") — what the name bridge matches.
    pub name: Option<String>,
}

/// Every streaming lineup in the capture, with its channels, WIDEST FIRST.
///
/// A Schedules Direct account holds up to four lineups, and a user can carry
/// several national streaming ones (Amazon Prime Video — `USA-AMZPV-X` —
/// plus, say, another service's lineup). Each is a different station set for
/// the same brands, so the IPTV guide reads ALL of them and lets the first
/// lineups that carries a station win (`iptv_epg::refresh`).
///
/// The OTA lineup is deliberately EXCLUDED: it is what the broadcast guide
/// reads (`fetch_sd_guide`), and an internet station that inherited a local
/// transmitter's schedule would be worse than no guide at all. Order is a
/// lineup Schedules Direct itself labels `IPTV`, then any other non-OTA one,
/// widest first inside each group.
///
/// `Ok(vec![])` = the capture was read and holds no streaming lineup (an
/// OTA-only account); `Err` = the capture itself could not be read.
pub fn iptv_lineups(
    db_path: Option<String>,
) -> Result<Vec<(String, Vec<SdIptvChannel>)>, String> {
    let path = db_path.map(PathBuf::from).unwrap_or_else(default_db_path);
    if !path.exists() {
        return Err(format!(
            "no Schedules Direct capture at {}",
            path.display()
        ));
    }
    let con = open_read_only(&path)?;
    let mut stmt = con
        .prepare(
            "SELECT lineup, UPPER(COALESCE(transport, '')), \
                    (SELECT COUNT(*) FROM channels c WHERE c.lineup = lineups.lineup) \
             FROM lineups WHERE lineup NOT LIKE '%OTA%'",
        )
        .map_err(|e| e.to_string())?;
    let mut lineups: Vec<(String, String, i64)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map_err(|e| e.to_string())?
        .filter_map(|row| row.ok())
        .collect();
    drop(stmt);
    // IPTV-labelled lineups first, then widest first: the broadest streaming
    // lineup is the one most likely to name a catalog station.
    lineups.sort_by(|a, b| {
        let iptv = (a.1 != "IPTV").cmp(&(b.1 != "IPTV"));
        iptv.then_with(|| b.2.cmp(&a.2)).then_with(|| a.0.cmp(&b.0))
    });

    let mut out = Vec::with_capacity(lineups.len());
    for (lineup, _transport, _channels) in lineups {
        let mut stmt = con
            .prepare(
                "SELECT c.channum, c.station, s.details \
                 FROM channels c JOIN stations s ON s.station = c.station \
                 WHERE c.lineup = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut channels: Vec<SdIptvChannel> = stmt
            .query_map([lineup.as_str()], |r| {
                let channum: Option<String> = r.get(0)?;
                let station: String = r.get(1)?;
                let details: String = r.get(2)?;
                Ok((channum.unwrap_or_default(), station, details))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|row| {
                let (vchannel, station, details) = row.ok()?;
                let details = serde_json::from_str::<serde_json::Value>(&details).ok();
                let text = |key: &str| {
                    details
                        .as_ref()
                        .and_then(|d| d.get(key))
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                };
                Some(SdIptvChannel {
                    vchannel: vchannel.trim().to_string(),
                    station,
                    callsign: text("callsign").unwrap_or_default(),
                    name: text("name"),
                })
            })
            .collect();
        channels.sort_by_cached_key(|c| channum_key(Some(&c.vchannel)));
        if !channels.is_empty() {
            out.push((lineup, channels));
        }
    }
    Ok(out)
}

/// One schedule row of the capture, resolved enough to be persisted as a guide
/// row by a caller that maps `station` onto its own id.
#[derive(Debug, Clone)]
pub struct SdGuideRow {
    /// SD station key (the query's join key, not a catalog id).
    pub station: String,
    pub start_ms: i64,
    pub end_ms: i64,
    /// Series title (`titles[0].title120`); "Program <id>" when the schedules
    /// row has no programs entry.
    pub title: String,
    pub description: Option<String>,
    /// SD `genres`, joined readably ("Crime drama, Mystery").
    pub category: Option<String>,
    pub episode_title: Option<String>,
}

/// Schedule rows for a set of SD station keys, `days_back`..`days_ahead`
/// around the capture's own clock.
///
/// `starttime` is SD's UTC wall time; `unixepoch()` reads the suffix-less
/// string as UTC and returns exact integer seconds (see the module note — the
/// `day` column is a UTC day, so the window bounds are formatted the same
/// way). A station the capture has no rows for simply yields nothing.
/// The guide's single genre field: SD's `genres` joined readably, plus
/// "Movie" when the airing's entity type says it is one.
///
/// A film whose genres only name the plot ("Drama, Action") is otherwise
/// indistinguishable from a drama series, which is why the marker rides in
/// the same field the IPTV guide stores (`SdGuideRow.category`) — the
/// viewer's movie browser reads one field for both guide sources.
fn guide_category(genres: Option<String>, entity_type: Option<&str>) -> Option<String> {
    let genres = genres
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let is_movie = entity_type.is_some_and(|kind| {
        kind.eq_ignore_ascii_case("movie") || kind.eq_ignore_ascii_case("film")
    });
    if !is_movie {
        return genres;
    }
    if genres.as_deref().is_some_and(|value| {
        let value = value.to_ascii_lowercase();
        value.contains("movie") || value.contains("film") || value.contains("cinema")
    }) {
        return genres;
    }
    Some(match genres {
        Some(genres) => format!("{genres}, Movie"),
        None => "Movie".to_string(),
    })
}

pub fn schedule_rows_for(
    db_path: Option<String>,
    stations: &[String],
    days_back: i64,
    days_ahead: i64,
) -> Result<Vec<SdGuideRow>, String> {
    if stations.is_empty() {
        return Ok(Vec::new());
    }
    let path = db_path.map(PathBuf::from).unwrap_or_else(default_db_path);
    let con = open_read_only(&path)?;
    let now_utc: i64 = con
        .query_row("SELECT CAST(strftime('%s','now') AS INTEGER)", [], |r| {
            r.get(0)
        })
        .unwrap_or_else(|_| crate::store::now_ms() / 1000);
    let placeholders = (0..stations.len())
        .map(|i| format!("?{}", i + 3))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT s.station, unixepoch(s.starttime), \
                unixepoch(s.starttime) + COALESCE(s.duration, 0), \
                COALESCE(NULLIF(json_extract(p.details, '$.titles[0].title120'), ''), \
                         'Program ' || s.program), \
                json_extract(p.details, '$.descriptions.description1000[0].description'), \
                json_extract(p.details, '$.descriptions.description100[0].description'), \
                json_extract(p.details, '$.episodeTitle150'), \
                (SELECT group_concat(j.value, ', ') \
                   FROM json_each(p.details, '$.genres') j), \
                COALESCE(NULLIF(json_extract(p.details, '$.entityType'), ''), \
                         NULLIF(json_extract(p.details, '$.program_type'), ''), \
                         CASE WHEN s.program LIKE 'MV%' THEN 'movie' END) \
         FROM schedules s LEFT JOIN programs p ON p.program = s.program \
         WHERE s.station IN ({placeholders}) \
           AND s.day BETWEEN strftime('%Y-%m-%d', ?1, 'unixepoch') \
                          AND strftime('%Y-%m-%d', ?2, 'unixepoch') \
         ORDER BY s.station, s.starttime"
    );
    let mut stmt = con.prepare(&sql).map_err(|e| e.to_string())?;
    let mut params: Vec<Box<dyn rusqlite::ToSql>> = vec![
        Box::new(now_utc - days_back.max(0) * 86_400),
        Box::new(now_utc + days_ahead.max(0) * 86_400),
    ];
    for station in stations {
        params.push(Box::new(station.clone()));
    }
    let mut out = Vec::new();
    let rows = stmt
        .query_map(
            rusqlite::params_from_iter(params.iter().map(|p| p.as_ref())),
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                ))
            },
        )
        .map_err(|e| format!("schedule query failed: {e}"))?;
    for row in rows {
        let (station, start, end, title, desc1000, desc100, episode, genres, entity_type) =
            row.map_err(|e| e.to_string())?;
        let (Some(start), Some(end)) = (start, end) else {
            continue; // an unparsable start time has no place on a grid
        };
        let clean = |v: Option<String>| v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let mut category = clean(genres);
        if entity_type.as_deref().is_some_and(|kind| {
            kind.eq_ignore_ascii_case("movie") || kind.eq_ignore_ascii_case("film")
        }) && !category.as_deref().is_some_and(|value| {
            let value = value.to_ascii_lowercase();
            value.contains("movie") || value.contains("film") || value.contains("cinema")
        }) {
            category = Some(match category {
                Some(genres) => format!("{genres}, Movie"),
                None => "Movie".to_string(),
            });
        }
        out.push(SdGuideRow {
            station,
            start_ms: start * 1000,
            end_ms: end * 1000,
            title: title,
            description: clean(desc1000).or_else(|| clean(desc100)),
            category,
            episode_title: clean(episode),
        });
    }
    Ok(out)
}

/// Artwork root: the sidecar tree `scripts/sd-fetch-artwork.py` writes
/// next to the capture ( ~/.xmltv/SD-artwork/<programID>/… ).
pub fn default_artwork_dir() -> PathBuf {
    default_db_path()
        .parent()
        .unwrap_or(&PathBuf::from("."))
        .join("SD-artwork")
}

/// The file the artwork fetcher leaves in the sidecar root after every run.
const ARTWORK_STATUS_FILE: &str = ".status.json";

/// The last run of `scripts/sd-fetch-artwork.py`, as the script recorded it.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SdArtworkRun {
    /// When the run wrote this record (ms since the epoch).
    pub at_ms: i64,
    /// `running` | `done` | `aborted`.
    pub state: String,
    pub images: Option<i64>,
    pub programs: Option<i64>,
    /// SD's own words when it stopped the run (the daily image counter).
    pub reason: Option<String>,
}

/// How fresh the artwork sidecar is — the answer to "why has the Coming up
/// grid only a couple of posters?".
///
/// The fetching is a cron job on the HOST, so a page cannot tell a show that
/// has no artwork from a fetch that stopped without asking someone. This
/// walks ONE level of the tree (the programme dirs) and reads the record the
/// script leaves behind, which is the difference between "nothing to fetch"
/// and "the account's daily image budget ran out".
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdArtworkStatus {
    pub root: String,
    pub exists: bool,
    /// Programme directories (`<programID>/`) under the root.
    pub programs: usize,
    /// Newest write in the tree, ms since the epoch (None when it is empty).
    pub newest_ms: Option<i64>,
    /// Age of that write in whole hours.
    pub age_hours: Option<i64>,
    pub last_run: Option<SdArtworkRun>,
}

fn ms_since_epoch(at: std::time::SystemTime) -> i64 {
    at.duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn sd_artwork_status(artwork_dir: Option<String>) -> SdArtworkStatus {
    let root = artwork_dir
        .map(PathBuf::from)
        .unwrap_or_else(default_artwork_dir);
    let exists = root.is_dir();
    let mut programs = 0usize;
    let mut newest: Option<i64> = None;
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            // One level only: the sidecar is `<root>/<programID>/…`, and a
            // programme dir's own mtime moves when a NEW image lands in it.
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            programs += 1;
            if let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) {
                let stamp = ms_since_epoch(modified);
                newest = Some(newest.map_or(stamp, |cur| cur.max(stamp)));
            }
        }
    }
    let last_run = std::fs::read_to_string(root.join(ARTWORK_STATUS_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<SdArtworkRun>(&text).ok());
    // The run's own stamp is a fact about the tree too: a pass that found
    // nothing new still moved it, and "stale" means nothing has LOOKED.
    if let Some(run) = &last_run {
        newest = Some(newest.map_or(run.at_ms, |cur| cur.max(run.at_ms)));
    }
    let age_hours = newest.map(|ms| (ms_since_epoch(std::time::SystemTime::now()) - ms).max(0) / 3_600_000);
    SdArtworkStatus {
        root: root.display().to_string(),
        exists,
        programs,
        newest_ms: newest,
        age_hours,
        last_run,
    }
}

#[cfg(test)]
mod artwork_status_tests {
    use super::*;

    fn scratch_root(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("thedorey-artwork-{tag}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn the_status_counts_programme_dirs_and_reads_the_last_run() {
        let root = scratch_root("status");
        std::fs::create_dir_all(root.join("SH000191120000")).unwrap();
        std::fs::create_dir_all(root.join("EP030921270008")).unwrap();
        std::fs::write(
            root.join(ARTWORK_STATUS_FILE),
            r#"{"atMs": 1794319733824, "images": 12, "state": "aborted",
                "programs": 60, "reason": "Maximum image downloads reached."}"#,
        )
        .unwrap();

        let status = sd_artwork_status(Some(root.display().to_string()));
        assert!(status.exists);
        assert_eq!(status.programs, 2);
        let run = status.last_run.expect("the run record is read back");
        assert_eq!(run.state, "aborted");
        assert_eq!(run.images, Some(12));
        assert!(run.reason.unwrap().contains("Maximum image downloads"));
        // A stamp ahead of the clock is clamped, never negative.
        assert!(status.age_hours.unwrap_or(-1) >= 0);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_missing_tree_is_reported_rather_than_invented() {
        let status = sd_artwork_status(Some("/nonexistent/thedorey-artwork-root".into()));
        assert!(!status.exists);
        assert_eq!(status.programs, 0);
        assert_eq!(status.newest_ms, None);
        assert_eq!(status.age_hours, None);
        assert!(status.last_run.is_none());
    }
}

/// One artwork image of a program, bytes inlined (base64). The asset
/// protocol's scope only covers app-data + the recordings dir — ~/.xmltv
/// is outside it, and widening the scope would expose the whole xmltv
/// tree to the webview — so the bytes ride in the command result instead
/// (few KB per image; the index caps images per program).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdArtworkImage {
    /// base64 of the image bytes (empty when the file could not be read).
    pub data_base64: String,
    /// mime type for the data: URL the frontend builds (jpeg/png/webp).
    pub mime: String,
    pub aspect: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub category: Option<String>,
    pub tier: Option<String>,
}

/// A cast member with an optional headshot (base64, same rationale as the
/// artwork images).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdCastMember {
    pub name: String,
    pub person_id: Option<String>,
    pub role: Option<String>,
    /// base64 headshot bytes when the sidecar has one, else null.
    pub image_base64: Option<String>,
}

/// One hit of a title search against the capture's series programs.
/// `title` is the guide's short title (titles[0].title120) that matched.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdProgramMatch {
    pub program_id: String,
    pub title: String,
}

/// Case-tolerant substring search by show title over the capture's
/// `programs` table (SeriesManager), scoped to rows still carrying the
/// details JSON. Spaces become `%` so 'Early Edition' still matches
/// "The Early Edition"-style 120-char titles carry-through. Classic SQL
/// substring LIKE is case-INSENSITIVE for ASCII on purpose here: e.g.
/// 'HOMERUN' matches "Home Run". No artwork sidecar is consulted —
/// only the program id is needed to re-enter showDetail().
pub fn sd_epg_program_search(
    title: &str,
    db_path: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<SdProgramMatch>, String> {
    let q = title.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let pattern = format!("%{}%", q.replace(' ', "%"));
    let lim = limit.unwrap_or(5).clamp(1, 50);
    let con = open_read_only(&default_db_path_for(db_path))?;
    let mut stmt = con
        .prepare(
            "SELECT program, COALESCE(json_extract(details, '$.titles[0].title120'), '')
             FROM programs
             WHERE details IS NOT NULL
               AND details != ''
               AND json_extract(details, '$.titles[0].title120') LIKE ?1
             ORDER BY CASE WHEN program LIKE 'SH%' THEN 0
                           WHEN program LIKE 'MV%' THEN 1
                           ELSE 2 END,
                      program
             LIMIT ?2",
        )
        .map_err(|e| format!("title search query failed: {e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![pattern, lim], |r| {
            Ok(SdProgramMatch {
                program_id: r.get(0)?,
                title: r.get(1)?,
            })
        })
        .map_err(|e| format!("title search bind failed: {e}"))?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

/// Everything the show-details modal needs for one SD program, gathered from
/// the artwork sidecar + capture DB (cast names/roles). No network: whatever
/// `sd-fetch-artwork.py` already fetched is all that is offered — the shell
/// never talks to Schedules Direct itself (account-scoped, rate-counted).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdProgramDetail {
    pub program_id: String,
    /// The series-level id (EP's program_supplemental in the capture); cast
    /// headshots and series art resolve under it in the sidecar.
    pub series_id: Option<String>,
    pub artwork: Vec<SdArtworkImage>,
    pub cast: Vec<SdCastMember>,
    /// SD program facts from the capture's programs.details JSON — the show
    /// modal's info beyond title/description.
    pub genres: Vec<String>,
    pub original_air_date: Option<String>,
    #[serde(rename = "isNew")]
    pub is_new: Option<bool>,
    #[serde(rename = "isRepeat")]
    pub is_repeat: Option<bool>,
    /// SD movie metadata: release year (and quality flag like "HD") when a
    /// movie airing carries it.
    pub movie_year: Option<i64>,
    pub movie_quality: Option<String>,
    /// Series/program description (descriptions.description1000[0] with
    /// tier fallbacks) — the recordings tiles' metadata when the row has
    /// no per-airing description of its own.
    pub description: Option<String>,
    /// episode | series | movie | sports (SD entityType / program_type).
    pub entity_type: Option<String>,
    /// Schedules Direct's USA content rating (`TV-14`, `PG-13`…). The capture
    /// carries no other verdict, so this is all a library tile can claim about
    /// a programme's rating — and nothing at all when it is absent.
    pub rating: Option<String>,
    /// Full celebrity records the Phase-3 sidecar carries
    /// (~/.xmltv/SD-artwork/celebrity/<personId>/info.json) — bio, extras.
    #[serde(rename = "celebrities")]
    pub celebrities: Vec<SdCelebrity>,
}

/// A cast member's full celebrity record (sidecar-carried, no network).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdCelebrity {
    pub person_id: String,
    pub name: String,
    /// Character/role list from the celebrity record (strings like
    // "Mary Richards — The Mary Tyler Moore Show").
    pub characters: Vec<String>,
    /// SD celebrity metadata: birthplace ("New York, NY, USA").
    pub birthplace: Option<String>,
    pub birthday: Option<String>,
    /// Free-text bio paragraph.
    pub bio: Option<String>,
    /// Additional images (all categories, base64) — headshots live on the
    /// cast member already; these carry fan/character/other art.
    pub images: Vec<SdArtworkImage>,
}

/// Read the artwork sidecar for a program id (its own dir, then its series
/// dir) and the capture's cast list for it. Missing sidecar → empty detail
/// (the frontend renders the modal exactly as before the artwork existed).
pub fn sd_epg_program_detail(
    program_id: &str,
    db_path: Option<String>,
    artwork_dir: Option<String>,
) -> Result<SdProgramDetail, String> {
    let program_id = program_id.trim().to_string();
    if program_id.is_empty() {
        return Err("empty program id".into());
    }
    let art_root = artwork_dir
        .map(PathBuf::from)
        .unwrap_or_else(default_artwork_dir);

    // Series id: prefer the sidecar (SH dir exists alongside the EP one),
    // fall back to the capture's program_supplemental column.
    let mut series_id: Option<String> = None;
    let con = open_read_only(&default_db_path_for(db_path))
        .ok()
        .and_then(|c| {
            // Keep the connection across both reads (cast + supplemental).
            Some(c)
        });
    let mut cast_rows: Vec<(String, Option<String>, Option<String>)> = Vec::new();
    let mut details: Option<serde_json::Value> = None;
    if let Some(c) = con.as_ref() {
        if let Ok(supp) = c.query_row(
            "SELECT program_supplemental FROM programs WHERE program = ?1",
            [program_id.as_str()],
            |r| r.get::<_, Option<String>>(0),
        ) {
            // The grabber writes '' (not NULL) when a program has no series
            // root — an empty id would synthesize sidecar lookups that can
            // never exist.
            series_id = supp.filter(|s| !s.trim().is_empty());
        }
        // The program's full details JSON (genres, movie metadata, air-date
        // flags) — the same blob the artwork cron mined artwork flags from.
        if let Ok(raw) = c.query_row(
            "SELECT details FROM programs WHERE program = ?1",
            [program_id.as_str()],
            |r| r.get::<_, Option<String>>(0),
        ) {
            details = raw.and_then(|s| serde_json::from_str(&s).ok());
        }
        if let Ok(mut stmt) = c.prepare(
            "SELECT json_extract(j.value, '$.name'), \
                    json_extract(j.value, '$.personId'), \
                    json_extract(j.value, '$.role') \
             FROM json_each((SELECT details FROM programs WHERE program = ?1), '$.cast') j",
        ) {
            if let Ok(rows) = stmt
                .query_map([program_id.as_str()], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })
                .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            {
                cast_rows = rows;
            }
        }
    }

    // Cast headshots: sidecar cast/<personId>.jpg under the series dir (the
    // program dir is the second resort). Bytes, not paths — see the struct
    // note on the asset-protocol scope.
    let headshot_for = |person_id: &str| -> Option<String> {
        for base in series_id.iter().chain(std::iter::once(&program_id)) {
            let p = art_root
                .join(base)
                .join("cast")
                .join(format!("{person_id}.jpg"));
            if p.is_file() {
                if let Ok(bytes) = std::fs::read(&p) {
                    if !is_image_bytes(&bytes) {
                        continue; // corrupt cached row (e.g. an SD error body saved as .jpg)
                    }
                    use base64::Engine as _;
                    return Some(base64::engine::general_purpose::STANDARD.encode(bytes));
                }
            }
        }
        None
    };

    let mut artwork: Vec<SdArtworkImage> = Vec::new();
    for base in std::iter::once(&program_id).chain(series_id.iter()) {
        let index_path = art_root.join(base).join("index.json");
        let Ok(raw) = std::fs::read_to_string(&index_path) else {
            continue;
        };
        let Ok(rows) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(items) = rows.as_array() else {
            continue;
        };
        for item in items {
            let Some(file) = item.get("file").and_then(|v| v.as_str()) else {
                continue;
            };
            let path = art_root.join(base).join(file);
            if !path.is_file() {
                continue; // index row without its bytes (metadata-only pass)
            }
            let Ok(bytes) = std::fs::read(&path) else {
                continue; // unreadable file: skip rather than surface a broken image
            };
            if !is_image_bytes(&bytes) {
                continue; // corrupt cached row (e.g. an SD error body saved as .jpg)
            }
            use base64::Engine as _;
            artwork.push(SdArtworkImage {
                data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                mime: mime_for_file(file),
                aspect: item
                    .get("aspect")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                width: item.get("width").and_then(|v| v.as_i64()),
                height: item.get("height").and_then(|v| v.as_i64()),
                category: item
                    .get("category")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                tier: item
                    .get("tier")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
            });
        }
    }

    let cast: Vec<SdCastMember> = cast_rows
        .into_iter()
        .filter(|(name, _, _)| !name.is_empty())
        .map(|(name, person_id, role)| {
            let image_base64 = person_id.as_deref().and_then(headshot_for);
            SdCastMember {
                name,
                person_id,
                role,
                image_base64,
            }
        })
        .collect();

    // Program facts from details: genres, movie metadata, air-date flags,
    // entityType. Fields are optional everywhere — one missing blob (left-
    // joined "Program <station>" rows) degrades to the modal as before.
    let details = details.as_ref();
    let dstr = |key: &str| -> Option<String> {
        details
            .and_then(|d| d.get(key))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let genres: Vec<String> = details
        .and_then(|d| d.get("genres"))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|g| g.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let (movie_year, movie_quality) = details
        .and_then(|d| d.get("movie"))
        .map(|m| {
            let year = m.get("year").and_then(|v| v.as_i64()).or_else(|| {
                // Some releases carry year inside releaseDate/tos.
                m.get("releaseDate")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.get(..4))
                    .and_then(|s| s.parse::<i64>().ok())
            });
            let quality = m
                .get("quality")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            (year, quality)
        })
        .unwrap_or((None, None));
    // entityType lives at the top level for program rows ("episode",
    // "series", "MV..." ids are movies). Fall back to the id shape.
    let entity_type = dstr("entityType")
        .or_else(|| dstr("program_type"))
        .or_else(|| {
            if program_id.starts_with("MV") {
                Some("movie".into())
            } else {
                None
            }
        });

    // Celebrity records (Phase-3 sidecar): cast personIds with an
    // SD-artwork/celebrity/<id>/info.json get bio + extra images.
    let mut celebrities: Vec<SdCelebrity> = Vec::new();
    for member in cast.iter().filter(|c| c.person_id.is_some()) {
        let pid = member.person_id.clone().unwrap_or_default();
        if pid.is_empty() || celebrities.iter().any(|c| c.person_id == pid) {
            continue; // one record per person
        }
        let info_path = art_root.join("celebrity").join(&pid).join("info.json");
        let Ok(raw) = std::fs::read_to_string(&info_path) else {
            continue; // no sidecar record → name/headshot-only card
        };
        let Ok(rec) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let name = rec
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let characters: Vec<String> = rec
            .get("characters")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|c| c.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut images: Vec<SdArtworkImage> = Vec::new();
        let celeb_dir = art_root.join("celebrity").join(&pid);
        for img in rec
            .get("images")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
        {
            let uri = img.get("uri").and_then(|v| v.as_str()).unwrap_or_default();
            let file = uri.rsplit('/').next().unwrap_or_default();
            if file.is_empty() {
                continue;
            }
            let path = celeb_dir.join(file);
            if !path.is_file() {
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            if !is_image_bytes(&bytes) {
                continue; // corrupt cached row (e.g. an SD error body saved as .jpg)
            }
            use base64::Engine as _;
            images.push(SdArtworkImage {
                data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                mime: mime_for_file(file),
                aspect: img
                    .get("aspect")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                width: img.get("width").and_then(|v| v.as_i64()),
                height: img.get("height").and_then(|v| v.as_i64()),
                category: img
                    .get("category")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                tier: img.get("tier").and_then(|v| v.as_str()).map(str::to_string),
            });
        }
        celebrities.push(SdCelebrity {
            person_id: pid,
            name,
            characters,
            birthplace: rec
                .get("birthplace")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            birthday: rec
                .get("birthday")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            bio: rec.get("bio").and_then(|v| v.as_str()).map(str::to_string),
            images,
        });
    }

    Ok(SdProgramDetail {
        program_id,
        series_id,
        artwork,
        cast,
        genres,
        original_air_date: dstr("originalAirDate"),
        is_new: details
            .and_then(|d| d.get("isNew"))
            .and_then(|v| v.as_bool()),
        is_repeat: details
            .and_then(|d| d.get("isRepeat"))
            .and_then(|v| v.as_bool()),
        movie_year,
        movie_quality,
        entity_type,
        description: details.and_then(sd_description),
        rating: details.and_then(sd_content_rating),
        celebrities,
    })
}

/// The USA content rating a programme carries (`contentRating[].code`), the
/// same field the Coming up window prices its rating chips from. A programme
/// with only foreign ratings keeps the first of those rather than claiming a
/// US one it does not have.
fn sd_content_rating(details: &serde_json::Value) -> Option<String> {
    let list = details.get("contentRating")?.as_array()?;
    let pick = list
        .iter()
        .find(|item| item.get("country").and_then(|v| v.as_str()) == Some("USA"))
        .or_else(|| list.first())?;
    let code = pick.get("code").and_then(|v| v.as_str())?.trim();
    if code.is_empty() {
        None
    } else {
        Some(code.to_string())
    }
}

/// First description paragraph, tier-fallen as Schedules Direct nests
/// them (160/250/500/1000-char value arrays of {description, language}).
fn sd_description(details: &serde_json::Value) -> Option<String> {
    for kind in [
        "description1000",
        "description600",
        "description250",
        "description100",
        "description160",
    ] {
        if let Some(arr) = details
            .get("descriptions")
            .and_then(|d| d.get(kind))
            .and_then(|v| v.as_array())
        {
            for item in arr {
                if let Some(text) = item.get("description").and_then(|v| v.as_str()) {
                    let t = text.trim();
                    if !t.is_empty() {
                        return Some(t.to_string());
                    }
                }
            }
        }
    }
    None
}

/// The recording library's per-episode resolver: the airing (schedule row)
/// of one series active at a given epoch, with its EPISODE title
/// (programs.details.episodeTitle150 — series rows carry no episode
/// titles), season/episode numbers when SD has them, and per-episode
/// description. The schedules row
/// usually points DIRECTLY at the episode (EP…) id; movies/mixes can
/// point at the SH — either lands under the series root via
/// program_supplemental. Verified against the live capture (847 MB,
/// 109k/913k rows): EPOCH → "A Number in the System" for a series id;
/// schedules.program is SH on some airings (no episode row exists), EP
/// on others. Absent station filtering on purpose: recordings store a
/// channel NAME, not an SD station id — any airing of the series
/// covering the start time is the right one in practice (re-runs on
/// sister channels carry the same title; the earliest covering row wins).
pub fn sd_epg_program_airing(
    program_id: &str,
    start_epoch: i64,
    db_path: Option<String>,
) -> Result<Option<SdProgramAiring>, String> {
    let id = program_id.trim();
    if id.is_empty() {
        return Ok(None);
    }
    let con = open_read_only(&default_db_path_for(db_path))?;
    // Anchor the series root: the id may be an SH (series), an EP (episode
    // of it), or an MV (movie; its own row).
    let series = con
        .query_row(
            "SELECT COALESCE(NULLIF(program_supplemental, ''), ?1) FROM programs WHERE program = ?1",
            [id],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .unwrap_or_else(|| id.to_string());
    let mut stmt = con
        .prepare(
            "SELECT s.program, \
                    COALESCE(json_extract(p.details, '$.episodeTitle150'), \
                             json_extract(p.details, '$.titles[0].title120'), ''), \
                    json_extract(p.details, '$.descriptions.description1000[0].description'), \
                    COALESCE(p.details, '{}') \
             FROM schedules s JOIN programs p ON p.program = s.program \
             WHERE p.program_supplemental = ?1 \
               AND unixepoch(s.starttime) <= ?2 \
               AND unixepoch(s.starttime) + COALESCE(s.duration, 0) > ?2 \
             ORDER BY s.starttime \
             LIMIT 1",
        )
        .map_err(|e| format!("airing query failed: {e}"))?;
    match stmt.query_row(rusqlite::params![series, start_epoch], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            r.get::<_, Option<String>>(2)?,
            r.get::<_, String>(3)?,
        ))
    }) {
        Ok((program_id, episode_title, description, raw_details)) => {
            let details = serde_json::from_str(&raw_details).unwrap_or(Value::Null);
            let (season_number, episode_number) =
                episode_numbers_from_details(&details, Some(&episode_title));
            Ok(Some(SdProgramAiring {
                program_id,
                episode_title,
                description,
                season_number,
                episode_number,
            }))
        }
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("airing lookup failed: {e}")),
    }
}

/// Extract ordinals from SD's structured metadata, falling back to common
/// episode-label forms such as `S2E7`, `2x07` and `Season 2 Episode 7`.
/// Metadata keys vary between SD capture versions, so nested objects are
/// searched by field name rather than relying on one fixed JSON path.
pub fn episode_numbers_from_details(
    details: &Value,
    episode_title: Option<&str>,
) -> (Option<u32>, Option<u32>) {
    let mut season = None;
    let mut episode = None;
    collect_episode_numbers(details, &mut season, &mut episode);
    if season.is_none() || episode.is_none() {
        let title = episode_title.unwrap_or_default();
        let (parsed_season, parsed_episode) = parse_episode_label(title);
        season = season.or(parsed_season);
        episode = episode.or(parsed_episode);
    }
    (season, episode)
}

fn collect_episode_numbers(value: &Value, season: &mut Option<u32>, episode: &mut Option<u32>) {
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                let normalized: String = key
                    .chars()
                    .filter(|ch| ch.is_ascii_alphanumeric())
                    .flat_map(char::to_lowercase)
                    .collect();
                if season.is_none()
                    && matches!(normalized.as_str(), "season" | "seasonnumber" | "seasonnum")
                {
                    *season = positive_number(value);
                }
                if episode.is_none()
                    && matches!(
                        normalized.as_str(),
                        "episode" | "episodenumber" | "episodenum"
                    )
                {
                    *episode = positive_number(value);
                }
                if (season.is_none() || episode.is_none())
                    && (normalized.contains("episode") || normalized.contains("syndicated"))
                {
                    if let Some(label) = value.as_str() {
                        let (parsed_season, parsed_episode) = parse_episode_label(label);
                        *season = (*season).or(parsed_season);
                        *episode = (*episode).or(parsed_episode);
                    }
                }
                collect_episode_numbers(value, season, episode);
            }
        }
        Value::Array(values) => {
            for value in values {
                collect_episode_numbers(value, season, episode);
            }
        }
        _ => {}
    }
}

fn positive_number(value: &Value) -> Option<u32> {
    let number = value
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<u32>().ok()));
    number.filter(|n| *n > 0)
}

fn parse_episode_label(value: &str) -> (Option<u32>, Option<u32>) {
    let bytes = value.as_bytes();
    for start in 0..bytes.len() {
        let first = bytes[start].to_ascii_lowercase();
        if first == b's' {
            let mut cursor = start + 1;
            if bytes.get(cursor..cursor + 5).is_some_and(|part| {
                part.iter()
                    .map(u8::to_ascii_lowercase)
                    .eq(b"eason".iter().copied())
            }) {
                cursor += 5;
            }
            cursor = skip_episode_separators(bytes, cursor);
            let Some((season, after_season)) = parse_digits(bytes, cursor) else {
                continue;
            };
            cursor = skip_episode_separators(bytes, after_season);
            if bytes.get(cursor).map(|byte| byte.to_ascii_lowercase()) != Some(b'e') {
                continue;
            }
            cursor += 1;
            if bytes.get(cursor..cursor + 6).is_some_and(|part| {
                part.iter()
                    .map(u8::to_ascii_lowercase)
                    .eq(b"pisode".iter().copied())
            }) {
                cursor += 6;
            } else if bytes.get(cursor).map(|byte| byte.to_ascii_lowercase()) == Some(b'p') {
                cursor += 1;
            }
            cursor = skip_episode_separators(bytes, cursor);
            if let Some((episode, _)) = parse_digits(bytes, cursor) {
                return (Some(season), Some(episode));
            }
        }
        if first.is_ascii_digit() {
            let Some((season, after_season)) = parse_digits(bytes, start) else {
                continue;
            };
            let cursor = skip_episode_separators(bytes, after_season);
            if bytes.get(cursor) == Some(&b'x') || bytes.get(cursor) == Some(&b'X') {
                if let Some((episode, _)) = parse_digits(bytes, cursor + 1) {
                    return (Some(season), Some(episode));
                }
            }
        }
    }
    (None, None)
}

fn skip_episode_separators(bytes: &[u8], mut cursor: usize) -> usize {
    while bytes
        .get(cursor)
        .is_some_and(|byte| byte.is_ascii_whitespace() || matches!(byte, b'.' | b'-' | b':'))
    {
        cursor += 1;
    }
    cursor
}

fn parse_digits(bytes: &[u8], mut cursor: usize) -> Option<(u32, usize)> {
    let start = cursor;
    let mut number = 0u32;
    while let Some(byte) = bytes.get(cursor).filter(|byte| byte.is_ascii_digit()) {
        number = number
            .checked_mul(10)?
            .checked_add(u32::from(*byte - b'0'))?;
        cursor += 1;
    }
    (cursor > start && number > 0).then_some((number, cursor))
}

/// One resolved airing (mirrors the TS SdProgramAiring interface).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SdProgramAiring {
    pub program_id: String,
    /// Per-episode title (episodeTitle150) — '' when SD carries none.
    pub episode_title: String,
    pub description: Option<String>,
    pub season_number: Option<u32>,
    pub episode_number: Option<u32>,
}

/// DB path resolution shared with the other commands (None → default). This
/// deliberately duplicates the tiny unwrap logic so the detail function does
/// not need to thread Option<PathBuf> through the same call sites.
fn default_db_path_for(db_path: Option<String>) -> PathBuf {
    db_path.map(PathBuf::from).unwrap_or_else(default_db_path)
}

/// True for genuine image bytes (JPEG/PNG/GIF/WEBP magic). The sidecar is
/// only trusted for files sd-fetch-artwork.py wrote; an older version of
/// that script saved Schedules Direct API error envelopes (JSON, e.g. code
/// 5002 MAX_IMAGE_DOWNLOADS answered with HTTP 200) as `*.jpg`. A magic
/// check here keeps such corrupt rows out of the show-details modal —
/// without it the shell inlines the error JSON as a broken "image"
/// (2026-10-12 artwork 404s on the LAN viewer).
pub(crate) fn is_image_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    bytes.starts_with(b"\xff\xd8\xff")             // JPEG
        || bytes.starts_with(b"\x89PNG\r\n\x1a\n") // PNG
        || bytes.starts_with(b"GIF87a")            // GIF
        || bytes.starts_with(b"GIF89a")
        || (bytes.starts_with(b"RIFF") && bytes.len() >= 12 && &bytes[8..12] == b"WEBP")
    // WEBP
}

/// Mime type from the sidecar file's extension (SD serves JPEG everywhere;
/// PNG/WebP are accepted by the chooser for future-proofing).
fn mime_for_file(file: &str) -> String {
    let lower = file.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png".into()
    } else if lower.ends_with(".webp") {
        "image/webp".into()
    } else {
        // SD image URIs are extensionless hashes; the bytes are JPEG there.
        "image/jpeg".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The id suffix is the station's OWN country, not a hardcoded `.us`.
    #[test]
    fn station_ids_follow_the_station_country() {
        assert_eq!(sd_station_id("KTVWDT", Some("USA")), "KTVWDT.us@SD");
        assert_eq!(sd_station_id("CITVDT", Some("Canada")), "CITVDT.ca@SD");
        assert_eq!(sd_station_id("CITVDT", Some("CAN")), "CITVDT.ca@SD");
        assert_eq!(sd_station_id("XEW", Some("Mexico")), "XEW.mx@SD");
        // A record with no country, or one we cannot name, falls back to the
        // US market rather than to an empty or invented suffix.
        assert_eq!(sd_station_id("XHGC", None), "XHGC.us@SD");
        assert_eq!(sd_station_id("XHGC", Some("Atlantis")), "XHGC.us@SD");
        // A two-letter code we do not have a name for is still the identity.
        assert_eq!(sd_station_id("RTBF", Some("BE")), "RTBF.be@SD");
    }

    /// Any `.xx@SD` id is a capture station — matching only `.us@SD` made a
    /// Canadian mapping look like a catalog id and drop out of every lookup.
    #[test]
    fn capture_station_ids_are_recognised_by_shape() {
        assert!(is_sd_station_id("KTVWDT.us@SD"));
        assert!(is_sd_station_id(" KTVWDT.ca@sd "), "case and padding do not matter");
        assert!(!is_sd_station_id("CNN.us"), "a catalog id is not a capture station");
        assert!(!is_sd_station_id("CNN.us@East"), "a region suffix is not the capture's");
        assert!(!is_sd_station_id("us@SD"), "no callsign is not an id");
        assert!(!is_sd_station_id("KTVWDT.u@SD"), "the country is two letters");
    }

    #[test]
    fn xmltv_home_falls_back_to_userprofile_on_windows() {
        // HOME wins (Linux + Git Bash on Windows both set it).
        assert_eq!(sd_home_dir(Some("/home/user".into()), None), "/home/user");
        assert_eq!(
            sd_home_dir(Some("/home/user".into()), Some("C:\\Users\\user".into())),
            "/home/user"
        );
        // Windows GUI processes (double-clicked Tauri shells, Strawberry Perl
        // sessions) usually have NO home var at all — USERPROFILE, the dir
        // Strawberry resolves `~` to, is the capture location then.
        assert_eq!(
            sd_home_dir(None, Some("C:\\Users\\user".into())),
            "C:\\Users\\user"
        );
        // An EMPTY HOME (some CI environments) must not hijack the fallback.
        assert_eq!(
            sd_home_dir(Some("".into()), Some("C:\\Users\\user".into())),
            "C:\\Users\\user"
        );
        // Last resort stays relative — sd_epg_status surfaces it verbatim.
        assert_eq!(sd_home_dir(None, None), ".");
        // The capture path shape (platform-neutral: compare the LAST TWO
        // components — PathBuf's separator semantics differ across OSes, so
        // a raw string compare would only hold on one platform).
        let db = default_db_path_from_home(sd_home_dir(None, Some("C:\\Users\\user".into())));
        let comps: Vec<String> = db
            .iter()
            .map(|c| c.to_string_lossy().into_owned())
            .collect();
        assert_eq!(comps.last().map(String::as_str), Some("SchedulesDirect.DB"));
        assert_eq!(
            comps.get(comps.len() - 2).map(String::as_str),
            Some(".xmltv")
        );
    }

    /// base64 decode for test assertions (std-only, mirrors the standard
    /// alphabet the code encodes with).
    fn use_base64_decode(input: &str) -> Vec<u8> {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD
            .decode(input)
            .unwrap_or_default()
    }

    /// Sidecar bytes must be real images before they ride the command
    /// result; an SD MAX_IMAGE_DOWNLOADS envelope saved as `.jpg` by an old
    /// artwork-cron run is the kind of corrupt row this refuses.
    #[test]
    fn image_bytes_recognizes_real_magics() {
        for ok in [
            b"\xff\xd8\xff\xe0rest".as_slice(),
            b"\x89PNG\r\n\x1a\nrest",
            b"GIF89arandombytes00000",
            b"RIFF\x00\x00\x00\x00WEBPrest",
        ] {
            assert!(is_image_bytes(ok), "should be image: {ok:02x?}");
        }
    }

    #[test]
    fn image_bytes_rejects_error_envelopes_and_junk() {
        for bad in [
            b"{\"response\":\"MAX_IMAGE_DOWNLOADS\",\"code\":5002}".as_slice(),
            b"<html>502</html>",
            b"short",
            b"".as_slice(),
        ] {
            assert!(!is_image_bytes(bad), "should NOT be image: {bad:02x?}");
        }
    }

    /// Build a minimal capture DB with the real schema (subset) and one
    /// day of schedule data. starttime is written as UTC wall time — SD's
    /// native encoding (the real capture DB stores the same; title-anchored
    /// 2026-10-06: KTVK "News at Noon" sits at 19:00Z) — and fetch_sd_guide's
    /// unixepoch() must read it as UTC regardless of the machine TZ.
    fn fixture_db(dir: &std::path::Path) -> PathBuf {
        let path = dir.join("SchedulesDirect.DB");
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute_batch(
            "CREATE TABLE lineups (lineup TEXT PRIMARY KEY, name TEXT, location TEXT, \
                transport TEXT, downloaded TEXT, modified TEXT, new_channels_selected INT, details TEXT);
             CREATE TABLE channels (lineup TEXT, station TEXT, channum TEXT, selected INT, details TEXT);
             CREATE TABLE stations (station TEXT PRIMARY KEY, details TEXT);
             CREATE TABLE schedules (station TEXT, day TEXT, starttime TEXT, duration INT, program TEXT, program_hash TEXT, details TEXT);
             CREATE TABLE programs (program TEXT PRIMARY KEY, hash TEXT, details TEXT, program_supplemental TEXT, downloaded TEXT);
             INSERT INTO lineups VALUES ('TEST-OTA-1', 'Local Broadcast', '85004', 'Antenna', '', '', 0, '');
             INSERT INTO stations VALUES ('111', '{\"callsign\":\"KAETDT\",\"name\":\"Arizona PBS\"}'),
                                          ('222', '{\"callsign\":\"KTVWDT\",\"name\":\"Univision 33\"}');
             INSERT INTO channels VALUES ('TEST-OTA-1', '111', '8.1', 1, '{}'),
                                          ('TEST-OTA-1', '222', '33.1', 1, '{}');
             -- Fixed UTC wall times; the guide test pins the absolute epoch.
             INSERT INTO schedules VALUES
               ('111', '2026-06-15', '2026-06-15 19:00:00', 1800, 'P1', '', ''),
               ('111', '2026-06-15', '2026-06-15 19:30:00', 1800, 'P2', '', ''),
               ('222', '2026-06-15', '2026-06-15 20:00:00', 3600, 'P1', '', '');
             INSERT INTO programs VALUES
               ('P1', '', '{\"titles\":[{\"title120\":\"Jeopardy!\"}],\"descriptions\":{\"description1000\":[{\"description\":\"Quiz show.\"}]},\"contentRating\":[{\"country\":\"USA\",\"code\":\"TV-G\"}]}', '', ''),
               ('P2', '', '{\"titles\":[{\"title120\":\"Wheel of Fortune\"}]}', '', '');",
        )
        .unwrap();
        path
    }

    #[test]
    fn status_discovers_lineups_and_counts() {
        let dir = tempfile_dir("sd-status");
        let path = fixture_db(&dir);
        let status = sd_epg_status(Some(path.display().to_string()));
        assert!(status.available, "status: {:?}", status);
        assert_eq!(status.lineups.len(), 1);
        assert_eq!(status.lineups[0].lineup, "TEST-OTA-1");
        assert_eq!(status.lineups[0].channels, 2);
        assert_eq!(status.stations, 2);
        assert_eq!(status.last_day.as_deref(), Some("2026-06-15"));
        // Freshness: the fixture's downloaded column is empty → MAX is
        // NULL → no stamp and no age. Seed a stamp and pin the arithmetic.
        assert_eq!(status.last_downloaded, None);
        assert_eq!(status.age_days, None);
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute_batch(
            "UPDATE lineups SET downloaded = strftime('%Y-%m-%d %H:%M:%S', 'now', '-3 days');",
        )
        .unwrap();
        drop(con);
        let status = sd_epg_status(Some(path.display().to_string()));
        assert_eq!(status.age_days, Some(3));
        assert!(status.last_downloaded.is_some());
    }

    #[test]
    fn guide_joins_programs_and_sorts_by_virtual_channel() {
        let dir = tempfile_dir("sd-guide");
        let path = fixture_db(&dir);
        let guide = fetch_sd_guide("TEST-OTA-1", Some(path.display().to_string()), None).unwrap();
        assert_eq!(guide.channels.len(), 2);
        // 8.1 sorts before 33.1.
        assert_eq!(guide.channels[0].vchannel, "8.1");
        assert_eq!(guide.channels[0].short_name, "KAETDT");
        // Guide ids are minted `<CALLSIGN>.us@SD` — the shape the mapping
        // picker stores, so sdBroadcastTimelines can join them.
        assert_eq!(guide.channels[0].station_id, "KAETDT.us@SD");
        assert_eq!(guide.channels[1].vchannel, "33.1");
        // Events carry decoded titles/descriptions/ratings and ordered offsets.
        let ev = &guide.channels[0].events;
        assert_eq!(ev.len(), 2);
        assert_eq!(ev[0].title, "Jeopardy!");
        assert_eq!(ev[0].description.as_deref(), Some("Quiz show."));
        assert_eq!(ev[0].rating.as_deref(), Some("TV-G"));
        assert!(
            ev[1].start_offset_seconds > ev[0].start_offset_seconds,
            "events must be ordered"
        );
        // End offsets honour the duration (30 min blocks).
        assert_eq!(ev[0].end_offset_seconds - ev[0].start_offset_seconds, 1800);
        // The artwork join key rides on every event: the schedules row's
        // program id (P1 here) is what sd_epg_program_detail resolves the
        // sidecar by. Fixture ids are synthetic (P1/P2), like the real
        // capture's EP…/SH…/MV… ids.
        assert_eq!(ev[0].program_id.as_deref(), Some("P1"));
        assert_eq!(ev[1].program_id.as_deref(), Some("P2"));
        assert_eq!(
            guide.channels[1].events[0].program_id.as_deref(),
            Some("P1")
        );
        // Regression pin (2026-10-06): starttime is UTC wall time, so
        // unixepoch() must yield the exact absolute epoch. The old
        // julianday(starttime,'utc') treated it as LOCAL wall time and
        // shifted every program by the machine's offset (7 h late in
        // Phoenix). Reconstruct P1's epoch from the offset anchor so the
        // assertion holds on any machine and fails under ANY TZ if the
        // conversion regresses: 2026-06-15T19:00:00Z = 1781550000.
        let p1_epoch = guide.now_utc_seconds + ev[0].start_offset_seconds;
        assert_eq!(p1_epoch, 1_781_550_000);
    }

    #[test]
    fn guide_rows_carry_genres_and_mark_movies() {
        let dir = tempfile_dir("sd-guide-genres");
        let path = fixture_db(&dir);
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute_batch(
            r#"INSERT INTO programs VALUES ('MV900', '', '{"titles":[{"title120":"Drama Movie"}],"genres":["Drama","Thriller"]}', '', ''), ('P5', '', '{"titles":[{"title120":"Talk Show"}],"genres":["Talk"]}', '', ''); INSERT INTO schedules VALUES ('111', '2026-06-15', '2026-06-15 21:00:00', 3600, 'MV900', '', ''), ('111', '2026-06-15', '2026-06-15 22:00:00', 3600, 'P5', '', '');"#,
        )
        .unwrap();
        drop(con);

        let guide = fetch_sd_guide("TEST-OTA-1", Some(path.display().to_string()), None).unwrap();
        let events = &guide.channels[0].events;
        let movie = events.iter().find(|event| event.title == "Drama Movie").unwrap();
        assert_eq!(movie.category.as_deref(), Some("Drama, Thriller, Movie"));
        let talk = events.iter().find(|event| event.title == "Talk Show").unwrap();
        assert_eq!(talk.category.as_deref(), Some("Talk"));
    }

    #[test]
    fn schedule_rows_mark_movies_even_when_genres_only_name_the_plot_genres() {
        let dir = tempfile_dir("sd-movie-categories");
        let path = fixture_db(&dir);
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute_batch(
            "INSERT INTO programs VALUES \
                 ('MV300', '', '{\"titles\":[{\"title120\":\"Drama Movie\"}],\"genres\":[\"Drama\",\"Action\"]}', '', ''), \
                 ('P4', '', '{\"titles\":[{\"title120\":\"Comedy Movie\"}],\"entityType\":\"movie\",\"genres\":[\"Comedy\"]}', '', ''); \
             INSERT INTO schedules VALUES \
                 ('111', '2026-06-15', '2026-06-15 21:00:00', 3600, 'MV300', '', ''), \
                 ('111', '2026-06-15', '2026-06-15 22:00:00', 3600, 'P4', '', '');",
        )
        .unwrap();
        drop(con);

        let rows =
            schedule_rows_for(Some(path.display().to_string()), &["111".into()], 365, 0).unwrap();
        let movie_id_fallback = rows.iter().find(|row| row.title == "Drama Movie").unwrap();
        assert_eq!(
            movie_id_fallback.category.as_deref(),
            Some("Drama, Action, Movie")
        );
        let explicit_type = rows.iter().find(|row| row.title == "Comedy Movie").unwrap();
        assert_eq!(explicit_type.category.as_deref(), Some("Comedy, Movie"));
    }

    /// The mapping picker: stations come back with `<CALLSIGN>.us@SD`
    /// ids, channum-ordered, deduped, with schedule coverage counts.
    #[test]
    fn stations_listing_mints_picker_ids_and_orders_by_channum() {
        let dir = tempfile_dir("sd-stations");
        let path = fixture_db(&dir);
        let con = rusqlite::Connection::open(&path).unwrap();
        // A second OTA lineup + an out-of-order channum to exercise the
        // numeric ordering (33.1 must sort after 8.1).
        con.execute_batch(
            "INSERT INTO lineups VALUES ('TEST-OTA-2', 'Other OTA', '85004', 'Antenna', '', '', 0, '');
             INSERT INTO stations VALUES ('333', '{\"callsign\":\"KDECDT\",\"name\":\"Decades\"}');
             INSERT INTO channels VALUES ('TEST-OTA-2', '333', '33.3', 1, '{}');
             INSERT INTO schedules VALUES ('333', '2026-06-15', '2026-06-15 20:00:00', 3600, 'P1', '', '');",
        )
        .unwrap();
        drop(con);

        let all = sd_epg_stations(None, Some(path.display().to_string())).unwrap();
        assert!(all.len() >= 3, "got: {all:?}");
        // Ids follow the '@SD' convention and carry coverage counts.
        let kaet = all.iter().find(|s| s.callsign == "KAETDT").unwrap();
        assert_eq!(kaet.station_id, "KAETDT.us@SD");
        assert_eq!(kaet.channum.as_deref(), Some("8.1"));
        assert_eq!(kaet.schedule_rows, 2);
        assert!(kaet.ota);
        // Enrichment fields surface for matching (fixture carries neither →
        // Some-None is fine, but seed one to pin the extraction).
        assert_eq!(kaet.affiliate, None);
        assert_eq!(kaet.logo_url, None);
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute_batch(
            "UPDATE stations SET details = '{\"callsign\":\"KAETDT\",\"name\":\"Arizona PBS\",\"affiliate\":\"PBS\",\"logo\":{\"URL\":\"https://x.test/l.png\"}}' WHERE station='111';",
        )
        .unwrap();
        drop(con);
        let enriched = sd_epg_stations(None, Some(path.display().to_string())).unwrap();
        let kaet2 = enriched.iter().find(|s| s.callsign == "KAETDT").unwrap();
        assert_eq!(kaet2.affiliate.as_deref(), Some("PBS"));
        assert_eq!(kaet2.logo_url.as_deref(), Some("https://x.test/l.png"));
        // Broadcast facts come from the lineup channel entry: the real
        // shape is {atscMajor:22, atscMinor:7, channel:"22.7", uhfVhf:18}
        // — physical RF distinct from virtual channel.
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute_batch(
            "UPDATE channels SET details = '{\"atscMajor\":8,\"atscMinor\":1,\"channel\":\"8.1\",\"uhfVhf\":18}' WHERE station='111';",
        )
        .unwrap();
        drop(con);
        let enriched2 = sd_epg_stations(None, Some(path.display().to_string())).unwrap();
        let kaet3 = enriched2.iter().find(|s| s.callsign == "KAETDT").unwrap();
        assert_eq!(kaet3.atsc_major, Some(8));
        assert_eq!(kaet3.atsc_minor, Some(1));
        assert_eq!(kaet3.uhf_vhf, Some(18));
        assert_eq!(kaet3.channum.as_deref(), Some("8.1"));
        // Numeric channum ordering across lineups: 8.1 before 33.3.
        let positions: Vec<usize> = ["8.1", "33.3"]
            .iter()
            .map(|ch| {
                all.iter()
                    .position(|s| s.channum.as_deref() == Some(*ch))
                    .unwrap()
            })
            .collect();
        assert!(positions[0] < positions[1], "8.1 must sort before 33.3");
        // Explicit lineup scoping also works.
        let one =
            sd_epg_stations(Some("TEST-OTA-1".into()), Some(path.display().to_string())).unwrap();
        assert_eq!(one.len(), 2);
        // Missing DB → friendly error, not a panic.
        let err = sd_epg_stations(None, Some("/nonexistent/x.db".into())).unwrap_err();
        assert!(err.contains("read-only"));
    }

    /// The recordings library's title resolver: a substring (space-as-%)
    /// title search over the capture's program rows, SH/MV rows BEFORE
    /// EPISODE (EP) ones so the recordings tiles bind to the series.
    #[test]
    fn title_search_matches_series_and_prefers_sh_ids() {
        let dir = tempfile_dir("sd-title-search");
        let path = fixture_db(&dir);
        let con = rusqlite::Connection::open(&path).unwrap();
        // A series SH + one of its EPISODE rows carrying the same short
        // title (the real capture's shape): SH result must win.
        con.execute_batch(
            "INSERT INTO programs VALUES \
                 ('SH900', '', '{\"titles\":[{\"title120\":\"The Early Edition\"}],\"descriptions\":{\"description1000\":[{\"description\":\"Morning headlines.\"}]}}', '', ''), \
                 ('EP900001', '', '{\"titles\":[{\"title120\":\"The Early Edition\"}],\"episodeTitle150\":\"Pilot\"}', 'SH900', '');",
        ).unwrap();
        drop(con);

        let hits =
            sd_epg_program_search("Early Edition", Some(path.display().to_string()), None).unwrap();
        assert!(
            hits.first().map(|h| h.program_id.as_str()) == Some("SH900"),
            "got: {hits:?}"
        );
        // Substring + space-as-% tolerance.
        assert!(
            sd_epg_program_search("early edition", Some(path.display().to_string()), None)
                .unwrap()
                .iter()
                .any(|h| h.program_id == "SH900")
        );
        // No match → empty, not an error.
        assert!(
            sd_epg_program_search("Absalom Absalom", Some(path.display().to_string()), None)
                .unwrap()
                .is_empty()
        );
        // Missing DB → friendly error, not a panic.
        let err = sd_epg_program_search("x", Some("/nonexistent/x.db".into()), None).unwrap_err();
        assert!(err.contains("read-only"));
    }

    /// Per-episode resolver: the schedule row of the series active at an
    /// epoch surfaces the covering episode's episodeTitle150 + description,
    /// even when queried with the series id (SH) itself.
    #[test]
    fn airing_lookup_resolves_the_episode_active_at_an_epoch() {
        let dir = tempfile_dir("sd-airing");
        let path = fixture_db(&dir);
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute_batch(
            "INSERT INTO programs VALUES \
                 ('SH900', '', '{\"titles\":[{\"title120\":\"The Terror: Devil in Silver\"}]}', '', ''), \
                 ('EP900004', '', '{\"titles\":[{\"title120\":\"The Terror: Devil in Silver\"}],\"episodeTitle150\":\"A Number in the System\",\"metadata\":{\"Gracenote\":{\"season\":2,\"episode\":7}},\"descriptions\":{\"description1000\":[{\"description\":\"Dorry receives a twisted procedure.\"}]}}', 'SH900', ''); \
             INSERT INTO schedules VALUES \
                 ('111', '2026-06-15', '2026-06-15 19:00:00', 1800, 'EP900004', '', '');",
        ).unwrap();
        drop(con);

        // Query by SERIES id; fixture pins 2026-06-15T19:00:00Z = 1781550000
        // (same epoch anchor as the guide regression pin).
        let info = sd_epg_program_airing("SH900", 1_781_550_300, Some(path.display().to_string()))
            .unwrap()
            .unwrap();
        assert_eq!(info.program_id, "EP900004");
        assert_eq!(info.episode_title, "A Number in the System");
        assert_eq!(
            info.description.as_deref(),
            Some("Dorry receives a twisted procedure.")
        );
        assert_eq!(info.season_number, Some(2));
        assert_eq!(info.episode_number, Some(7));
        // Episode id itself also anchors to the series root.
        let by_ep =
            sd_epg_program_airing("EP900004", 1_781_550_300, Some(path.display().to_string()))
                .unwrap()
                .unwrap();
        assert_eq!(by_ep.program_id, "EP900004");
        // Outside the airing window → None (recording predates the capture).
        assert!(sd_epg_program_airing(
            "SH900",
            1_781_550_000 + 100_000,
            Some(path.display().to_string())
        )
        .unwrap()
        .is_none());
        // Unknown/empty ids degrade to None, not errors.
        assert!(
            sd_epg_program_airing("SH404", 1_781_550_300, Some(path.display().to_string()))
                .unwrap()
                .is_none()
        );
        assert!(
            sd_epg_program_airing("", 1_781_550_300, Some(path.display().to_string()))
                .unwrap()
                .is_none()
        );
        // Missing DB → friendly error, not a panic.
        let err = sd_epg_program_airing("SH900", 1, Some("/nonexistent/x.db".into())).unwrap_err();
        assert!(err.contains("read-only"));
    }

    #[test]
    fn episode_numbers_read_structured_fields_and_episode_labels() {
        assert_eq!(
            episode_numbers_from_details(
                &serde_json::json!({"metadata": {"Gracenote": {"season": 3, "episode": 12}}}),
                None,
            ),
            (Some(3), Some(12))
        );
        assert_eq!(
            episode_numbers_from_details(&serde_json::json!({"episodeNumber": "S2E07"}), None),
            (Some(2), Some(7))
        );
        assert_eq!(
            episode_numbers_from_details(&Value::Null, Some("S6 E4 — Pilot")),
            (Some(6), Some(4))
        );
        assert_eq!(
            episode_numbers_from_details(&Value::Null, Some("2x07 The Example")),
            (Some(2), Some(7))
        );
        assert_eq!(
            episode_numbers_from_details(&Value::Null, Some("Season 5 Episode 9")),
            (Some(5), Some(9))
        );
        assert_eq!(
            episode_numbers_from_details(&Value::Null, Some("A Number in the System")),
            (None, None)
        );
    }

    /// The capture is read through a handle that may RECOVER a hot journal but
    /// can never change the capture: `query_only` refuses an INSERT while the
    /// engine is still free to roll back a grab that died mid-transaction.
    #[test]
    fn the_capture_reader_recovers_but_never_writes() {
        let dir = std::env::temp_dir().join(format!("sd-readonly-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("SchedulesDirect.DB");
        {
            let con = rusqlite::Connection::open(&path).unwrap();
            con.execute_batch("CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1);")
                .unwrap();
        }
        let con = open_read_only(&path).expect("open the capture");
        let n: i64 = con
            .query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        assert!(
            con.execute("INSERT INTO t VALUES (2)", []).is_err(),
            "the reader must not write through the capture handle"
        );
        drop(con);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_db_reports_a_friendly_error() {
        let status = sd_epg_status(Some("/nonexistent/SchedulesDirect.DB".into()));
        assert!(!status.available);
        assert!(status
            .error
            .unwrap_or_default()
            .contains("tv_grab_zz_sdjson_sqlite"));
    }

    /// The artwork-sidecar detail: index.json rows resolve to sidecar files
    /// (EP dir first, then its series dir), cast members gain headshot paths
    /// from <series>/cast/<personId>.jpg, and a missing sidecar degrades to
    /// empty vectors (modal renders exactly as before the artwork existed).
    #[test]
    fn program_detail_resolves_sidecar_artwork_and_cast_headshots() {
        let dir = tempfile_dir("sd-detail");
        let path = fixture_db(&dir);
        // Give P1 a cast list with a personId the sidecar has a headshot for.
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute(
            "UPDATE programs SET details = json_set(?, '$.cast', \
                 json('[{\"name\":\"Dan Stevens\",\"personId\":\"303893\",\"role\":\"Actor\"},\
                       {\"name\":\"\"}]')) \
             WHERE program = 'P1'",
            ["{\"titles\":[{\"title120\":\"Jeopardy!\"}],\"descriptions\":{\"description1000\":[{\"description\":\"Quiz show.\"}]},\"contentRating\":[{\"country\":\"USA\",\"code\":\"TV-G\"}]}"] as [&str; 1],
        )
        .unwrap();
        con.execute(
            "UPDATE programs SET program_supplemental = 'SH-P1' WHERE program = 'P1'",
            [],
        )
        .unwrap();
        drop(con);

        // The sidecar: artwork under both the program dir and its series
        // dir, a headshot under the series cast dir, plus an index row whose
        // bytes were never downloaded (metadata-only pass) that must be
        // skipped rather than surfaced as a broken image.
        let art_root = dir.join("SD-artwork");
        let ep_dir = art_root.join("P1");
        let sh_dir = art_root.join("SH-P1");
        std::fs::create_dir_all(&ep_dir).unwrap();
        std::fs::create_dir_all(sh_dir.join("cast")).unwrap();
        std::fs::write(ep_dir.join("ep-poster.jpg"), b"\xff\xd8\xff\xe0ep-bytes").unwrap();
        std::fs::write(
            sh_dir.join("series-poster.jpg"),
            b"\xff\xd8\xff\xe0sh-bytes",
        )
        .unwrap();
        std::fs::write(
            sh_dir.join("cast").join("303893.jpg"),
            b"\xff\xd8\xff\xe0face-bytes",
        )
        .unwrap();
        std::fs::write(
            ep_dir.join("index.json"),
            r#"[
                 {"file":"ep-poster.jpg","aspect":"3x4","width":270,"height":360,"category":"Iconic","tier":"Episode"},
                 {"file":"gone.jpg","aspect":"3x4","category":"Iconic","tier":"Episode"}
               ]"#,
        )
        .unwrap();
        std::fs::write(
            sh_dir.join("index.json"),
            r#"[{"file":"series-poster.jpg","aspect":"3x4","width":540,"height":720,"category":"Iconic","tier":"Series"}]"#,
        )
        .unwrap();

        let detail = sd_epg_program_detail(
            "P1",
            Some(path.display().to_string()),
            Some(art_root.display().to_string()),
        )
        .unwrap();
        assert_eq!(detail.program_id, "P1");
        assert_eq!(detail.series_id.as_deref(), Some("SH-P1"));
        // EP's own index first; the SH poster fills in after; the byteless
        // index row (gone.jpg) must NOT appear. Bytes ride inline (base64),
        // so the assertions decode against the files the test wrote.
        let sources: Vec<Vec<u8>> = detail
            .artwork
            .iter()
            .map(|a| use_base64_decode(&a.data_base64))
            .collect();
        assert_eq!(
            sources,
            vec![
                b"\xff\xd8\xff\xe0ep-bytes".to_vec(),
                b"\xff\xd8\xff\xe0sh-bytes".to_vec()
            ],
            "{sources:?}"
        );
        assert_eq!(detail.artwork[0].tier.as_deref(), Some("Episode"));
        assert_eq!(detail.artwork[1].tier.as_deref(), Some("Series"));
        assert_eq!(detail.artwork[0].mime, "image/jpeg");

        // Cast: the record with a sidecar headshot gets its absolute path;
        // the empty-name entry is dropped entirely.
        assert_eq!(detail.cast.len(), 1);
        let member = &detail.cast[0];
        assert_eq!(member.name, "Dan Stevens");
        assert_eq!(member.person_id.as_deref(), Some("303893"));
        assert_eq!(member.role.as_deref(), Some("Actor"));
        let shot = member.image_base64.as_deref().unwrap();
        let decoded = use_base64_decode(shot);
        assert_eq!(decoded, b"\xff\xd8\xff\xe0face-bytes");

        // Program facts from details (the modal's NEW badge, genres, movie
        // info) ride alongside artwork; absent fields degrade to None.
        assert_eq!(detail.genres, Vec::<String>::new());
        assert!(detail.original_air_date.is_none());
        assert!(detail.entity_type.is_none());

        // Celebrity sidecar: a Phase-3 record gives the person bio + extra
        // images keyed by personId.
        let celeb_dir = art_root.join("celebrity").join("303893");
        std::fs::create_dir_all(&celeb_dir).unwrap();
        std::fs::write(
            celeb_dir.join("char-art.jpg"),
            b"\xff\xd8\xff\xe0char-bytes",
        )
        .unwrap();
        std::fs::write(
            celeb_dir.join("info.json"),
            r#"{"personId":"303893","name":"Dan Stevens",
                 "characters":["Matthew — Downton Abbey"],
                 "birthplace":"London, England, UK","birthday":"1982-10-10",
                 "bio":"English actor.",
                 "images":[{"uri":"https://img/char-art.jpg","category":"Character Art",
                            "width":600,"height":800,"aspect":"3x4"}]}"#,
        )
        .unwrap();
        let with_celeb = sd_epg_program_detail(
            "P1",
            Some(path.display().to_string()),
            Some(art_root.display().to_string()),
        )
        .unwrap();
        assert_eq!(with_celeb.celebrities.len(), 1);
        let celeb = &with_celeb.celebrities[0];
        assert_eq!(celeb.person_id, "303893");
        assert_eq!(celeb.name, "Dan Stevens");
        assert_eq!(
            celeb.characters,
            vec!["Matthew — Downton Abbey".to_string()]
        );
        assert_eq!(celeb.birthplace.as_deref(), Some("London, England, UK"));
        assert_eq!(celeb.bio.as_deref(), Some("English actor."));
        assert_eq!(celeb.images.len(), 1, "byteless image rows must be skipped");
        let img = &celeb.images[0];
        assert_eq!(img.category.as_deref(), Some("Character Art"));
        assert_eq!(
            use_base64_decode(&img.data_base64),
            b"\xff\xd8\xff\xe0char-bytes",
            "extra image bytes ride inline like cast headshots"
        );

        // A completely missing sidecar: empty artwork, cast still resolved
        // from the capture (names are DB truth; images are just enrichment).
        let bare = sd_epg_program_detail(
            "P2",
            Some(path.display().to_string()),
            Some(art_root.display().to_string()),
        )
        .unwrap();
        assert!(bare.artwork.is_empty());
        assert!(bare.series_id.is_none());
        assert!(bare.celebrities.is_empty());
    }

    /// Movie facts: the SD movie blob becomes year + quality, and MV ids
    /// type as movies even when the details blob leaves entityType empty.
    #[test]
    fn program_detail_movie_facts_and_entity_type() {
        let dir = tempfile_dir("sd-movie");
        let path = fixture_db(&dir);
        let con = rusqlite::Connection::open(&path).unwrap();
        con.execute(
            "UPDATE programs SET details = ? WHERE program = 'P1'",
            [r#"{"titles":[{"title120":"Test Movie"}],"entityType":"",
                 "genres":["Comedy","Action"],"originalAirDate":"1994-07-06",
                 "movie":{"year":1994,"quality":"HD"}}"#] as [&str; 1],
        )
        .unwrap();
        // An MV id with the same silent blob infers movie from the SHAPE.
        con.execute(
            "UPDATE programs SET program = 'MV012345678901', \
             program_supplemental = NULL WHERE program = 'P1'",
            [],
        )
        .unwrap();
        drop(con);
        let detail =
            sd_epg_program_detail("MV012345678901", Some(path.display().to_string()), None)
                .unwrap();
        assert_eq!(
            detail.genres,
            vec!["Comedy".to_string(), "Action".to_string()]
        );
        assert_eq!(detail.original_air_date.as_deref(), Some("1994-07-06"));
        assert_eq!(detail.movie_year, Some(1994));
        assert_eq!(detail.movie_quality.as_deref(), Some("HD"));
        // MV-shaped ids infer movie when the blob is silent.
        assert_eq!(detail.entity_type, Some("movie".to_string()));
        assert!(detail.is_new.is_none() && detail.is_repeat.is_none());
    }

    /// Live probe against the bench box's real capture DB. Ignored by
    /// default (needs ~/.xmltv/SchedulesDirect.DB); run explicitly with
    /// `cargo test --lib sd_epg -- --ignored`.
    #[test]
    #[ignore]
    fn real_db_status_and_guide_probe() {
        let status = sd_epg_status(None);
        println!("status: {status:#?}");
        assert!(status.available, "status: {status:?}");
        assert!(!status.lineups.is_empty());
        let lineup = status.lineups[0].lineup.clone();
        let guide = fetch_sd_guide(&lineup, None, None).expect("guide fetch");
        let titled = guide
            .channels
            .iter()
            .filter(|c| c.events.iter().any(|e| !e.title.is_empty()))
            .count();
        println!(
            "lineup {lineup}: {} channels, {} with titled events, first: {}",
            guide.channels.len(),
            titled,
            guide
                .channels
                .first()
                .map(|c| format!(
                    "{} {} ({} events)",
                    c.vchannel,
                    c.short_name,
                    c.events.len()
                ))
                .unwrap_or_default(),
        );
        assert!(!guide.channels.is_empty());
        // The mapping-picker listing against the real capture: ids minted,
        // channum-ordered, coverage counts present.
        let stations = sd_epg_stations(None, None).expect("station listing");
        println!(
            "stations: {} (first 5: {})",
            stations.len(),
            stations
                .iter()
                .take(5)
                .map(|s| format!(
                    "{} {} [{}]",
                    s.channum.as_deref().unwrap_or("?"),
                    s.station_id,
                    s.schedule_rows
                ))
                .collect::<Vec<_>>()
                .join(", ")
        );
        assert!(!stations.is_empty());
        assert!(stations.iter().all(|s| s.station_id.ends_with(".us@SD")));
    }

    fn tempfile_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sd-epg-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
