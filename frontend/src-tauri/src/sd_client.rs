//! Native Schedules Direct capture client — replaces `tv_grab_zz_sdjson_sqlite`
//! (which needs Perl/Strawberry on Windows) while writing the EXACT capture
//! schema that grabber maintains, so `sd_epg.rs`, the About panel, the LAN
//! artwork script and the mapping picker read the DB unchanged.
//!
//! REST flow (SD 20141201, pinned against the bench's live capture and the
//! grabber's own client code):
//!   POST /token      {username, password: sha1_hex} → session token (24 h)
//!   GET  /status     account + lineups. Also THE token probe: a stored token
//!     is trusted only after a successful /status GET; on failure → re-login.
//!     (The capture's `token` stamp column is NOT a meaningful epoch on the
//!     bench DB, so the probe — not arithmetic — is the authority.)
//!   GET  /lineups/ID → map (channel rows) + stations (metadata)
//!   POST /schedules/md5 → {stationID: {date: {code, md5, lastModified}}}
//!   POST /schedules  [{stationID, date: [days]}] → per-day program lists
//!   POST /programs   [ids...] → program metadata (EP → series pointer)
//!
//! Capture conventions verified against the bench DB:
//!   settings: username, passwordhash (sha1 hex, NOT the raw password),
//!             token "<hash> <something>", version "2"
//!   lineups.details = the /status envelope object for that lineup
//!   channels.details = the map entry; selected = 1; NO unique constraint —
//!     a lineup refresh must DELETE the lineup's rows first or it doubles
//!   schedules: (station, day, starttime, duration) PK; program_hash is the
//!     ENTRY's md5; starttime = airDateTime with 'T'→' ', 'Z' dropped (UTC
//!     wall time, same encoding AGENTS.md pins for the capture DB)
//!   stations_schedules_hash.details = the md5 envelope, hash = its MD5
//!   programs.hash = the program object's md5; program_supplemental =
//!     "SH<code>0000" series pointer for EP ids; MV/TTP/SH → NULL
//!   `downloaded` stamps = strftime('Y-m-d H:M:S','now') (UTC) — freshness
//!     is measured with exactly that frame, never machine-local wall time
//!
//! Scheduling (product decision): in-app only — catch-up on launch, re-check
//! every 15 min while the app is open (spawn_scheduler from lib.rs setup).
//! The About panel offers Grab-now (spawn_grab). No OS task is created.

use crate::sd_epg::default_db_path;
use reqwest::blocking::Client;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value as Json};
use sha1::{Digest, Sha1};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(crate) const REST_URL: &str = "https://json.schedulesdirect.org/20141201";
/// Guide window: 30 days, starting YESTERDAY — the past-1 day keeps the
/// guide's "just aired" rows refreshed right after a launch catch-up
/// (AGENTS.md: rows are UTC wall time, the past day is still being watched).
const WINDOW_DAYS_BACK: i64 = 1;
const WINDOW_DAYS: i64 = 30;
/// SD chunk caps (mirrors the grabber's constants).
const MD5_CHUNK: usize = 1000;
/// Station-days per /schedules request. The reply for one station-day is
/// ~8 KB, so 500 keeps a response near 4 MB — large enough to amortise the
/// round trip, small enough to stay well inside the 90 s client timeout.
const SCHEDULE_DAYS_PER_REQUEST: usize = 500;
const PROGRAM_CHUNK: usize = 4000;
/// Server-queue retry patience (SD returns 202 and queued-code 7100/6001).
const MAX_RETRIES: u32 = 10;
const USER_AGENT: &str = concat!(
    "thedorey/",
    env!("CARGO_PKG_VERSION"),
    " (Schedules Direct capture; replaces tv_grab_zz_sdjson_sqlite)"
);

// ---------------------------------------------------------------------------
// shared status (About panel + gating) and app handle for phase events
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GrabStatus {
    /// Linked-ness comes from the capture settings (username+passwordhash).
    pub linked: bool,
    pub running: bool,
    /// Current phase label while running ("login", "lineups", ...).
    pub phase: Option<String>,
    /// Finish stamp of the LAST successful grab, else the last error.
    pub ok: Option<String>,
    pub error: Option<String>,
    /// Unix secs before which the AUTOMATIC scheduler will not try again
    /// (absent = no wait; the About panel shows it under the error).
    pub retry_at: Option<i64>,
    /// Unix secs of the last FAILED attempt, so About can say when and not
    /// just why. Restored from disk, so a restart does not forget it.
    pub failed_at: Option<i64>,
}

/// What survives a restart: the last outcome and the wait SD asked us for.
/// A deploy used to wipe both, so the fresh process logged in on its first
/// tick and About had nothing to say about the failure that had just
/// happened — the account-stand-down only held while the process lived.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrabMemory {
    ok: Option<String>,
    error: Option<String>,
    retry_at: Option<i64>,
    failed_at: Option<i64>,
}

/// `<app-data>/sd-grab-state.json` — beside the app's own state, never in the
/// capture (the capture is the grabber's file and holds someone else's
/// schema).
fn state_path(app: &crate::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().ok()?;
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join("sd-grab-state.json"))
}

fn load_state_from(path: &Path) -> Option<GrabMemory> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn save_state_to(path: &Path, mem: &GrabMemory) {
    let Ok(text) = serde_json::to_string(mem) else {
        return;
    };
    let part = path.with_extension("json.part");
    if std::fs::write(&part, text).is_ok() && std::fs::rename(&part, path).is_err() {
        let _ = std::fs::remove_file(&part);
    }
}

/// Write the current outcome + wait for the next process to inherit.
fn persist() {
    let Some(app) = APP_HANDLE.get() else {
        return; // before setup: nothing to persist to, nothing to remember
    };
    let Some(path) = state_path(app) else {
        return;
    };
    let st = last_state().lock().unwrap().clone();
    save_state_to(
        &path,
        &GrabMemory {
            ok: st.ok,
            error: st.error,
            retry_at: next_auto_grab(),
            failed_at: st.failed_at,
        },
    );
}

/// Adopt the previous process's outcome before the first scheduler tick: the
/// reason the capture stopped, and how long SD asked us to stay away, both
/// outlive a restart (a deploy is the usual restart, and re-logging in on
/// every deploy is how the account stayed refused on the bench).
pub fn restore_state() {
    let Some(app) = APP_HANDLE.get() else {
        return;
    };
    let Some(path) = state_path(app) else {
        return;
    };
    let Some(mem) = load_state_from(&path) else {
        return;
    };
    {
        let mut st = last_state().lock().unwrap();
        st.ok = mem.ok;
        st.error = mem.error;
        st.failed_at = mem.failed_at;
    }
    if let Some(until) = mem.retry_at {
        *NEXT_AUTO_GRAB
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap() = Some(until);
    }
    if let Some(err) = last_state().lock().unwrap().error.clone() {
        eprintln!("[sd_client] previous grab failed: {err}");
    }
}

static RUNNING: AtomicBool = AtomicBool::new(false);
static LAST_STATE: OnceLock<Mutex<GrabStatus>> = OnceLock::new();
static APP_HANDLE: OnceLock<crate::AppHandle> = OnceLock::new();
/// Earliest unix secs for the next automatic grab (see `note_failure`).
static NEXT_AUTO_GRAB: OnceLock<Mutex<Option<i64>>> = OnceLock::new();

/// Wait after a grab that failed for a reason that may clear on its own (a
/// network drop, a 5xx, a queued server).
const GRAB_RETRY_SECS: i64 = 6 * 60 * 60;
/// Wait after Schedules Direct REFUSED the account itself (JSON access
/// disabled, inactive subscription, bad password). Retrying cannot fix any of
/// those, and a login every 15 minutes against a throttled API is exactly how
/// the real reason gets buried — and how the account was flagged to begin
/// with. Waiting a day also means the account heals without an app restart.
const ACCOUNT_REFUSAL_RETRY_SECS: i64 = 24 * 60 * 60;

fn secs_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn next_auto_grab() -> Option<i64> {
    *NEXT_AUTO_GRAB
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap()
}

/// True when SD refused the ACCOUNT rather than the request: the API's own
/// codes, in the `(HTTP n): message` shape `api_call` builds.
///
/// 4002 bad username/password, 4003 account expired/inactive, 4005 JSON
/// account access disabled (the one the bench account actually hit on
/// 2026-10-28 — `JSON_ACCOUNT_ACCESS_DISABLED`, fixed only by SD support),
/// 4102 no lineups on the account.
fn is_account_refusal(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    // `api_call` builds `SD API error (HTTP <code>): <message>` — the message
    // is SD's own, and it is what names the refusal even when HTTP says 400.
    if ["4002", "4003", "4005", "4102"]
        .iter()
        .any(|code| e.contains(code))
    {
        return true;
    }
    [
        "json has been disabled",
        "json_account_access_disabled",
        "account is inactive",
        "account has expired",
        "account inactive",
        "invalid user",
        "bad username",
        "username/password",
        "incorrect password",
        "no lineups",
    ]
    .iter()
    .any(|phrase| e.contains(phrase))
}

/// Remember why a grab failed: either wait out a transient fault or stand
/// down for a day on an account refusal.
fn note_failure(err: &str) {
    let wait = if is_account_refusal(err) {
        ACCOUNT_REFUSAL_RETRY_SECS
    } else {
        GRAB_RETRY_SECS
    };
    let until = secs_now() + wait;
    *NEXT_AUTO_GRAB.get_or_init(|| Mutex::new(None)).lock().unwrap() = Some(until);
}

fn clear_failure() {
    *NEXT_AUTO_GRAB.get_or_init(|| Mutex::new(None)).lock().unwrap() = None;
}

fn last_state() -> &'static Mutex<GrabStatus> {
    LAST_STATE.get_or_init(|| Mutex::new(GrabStatus::default()))
}

/// lib.rs setup stores the handle so background grabs (launch catch-up,
/// hourly check) can emit `sd://grab` phase events like media.rs does.
pub fn set_app_handle_for_background(app: crate::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

fn emit_event(payload: &GrabStatus) {
    if let Some(app) = APP_HANDLE.get() {
        use tauri::Emitter;
        let _ = app.emit("sd://grab", payload);
    }
}

fn patch_status(mutate: impl FnOnce(&mut GrabStatus)) {
    let mut st = last_state().lock().unwrap();
    mutate(&mut st);
    let snapshot = st.clone();
    emit_event(&snapshot);
}

/// Snapshot; linked-ness read live from the capture settings.
pub fn grab_status() -> GrabStatus {
    let mut st = last_state().lock().unwrap().clone();
    st.running = RUNNING.load(Ordering::SeqCst);
    st.linked = linked(&default_db_path()).unwrap_or(false);
    // Only a wait still in the future is worth reporting; a passed stamp is
    // "the scheduler may try again", not a pending retry.
    st.retry_at = next_auto_grab().filter(|t| *t > secs_now());
    st
}

// ---------------------------------------------------------------------------
// pure helpers (pinned by tests)
// ---------------------------------------------------------------------------

/// SD password hash: sha1 hex (uppercase) of the raw password.
pub fn password_hash_hex(password: &str) -> String {
    let h = Sha1::digest(password.as_bytes());
    h.iter().map(|b| format!("{b:02X}")).collect()
}

/// Split the settings `token` value "<hash> <anything>" → hash part.
pub fn parse_token_setting(value: &str) -> Option<String> {
    let hash = value.split(' ').next()?.trim();
    if hash.is_empty() || hash.bytes().any(|b| !b.is_ascii_hexdigit()) {
        return None;
    }
    Some(hash.to_string())
}

/// The grab window: 30 days ending +28, starting yesterday ("YYYY-MM-DD").
/// Pure civil-date arithmetic — Hinnant civil-from-days, no chrono dep.
pub fn grab_window(today_epoch_days: i64) -> Vec<String> {
    // 30 entries: offsets -1 (yesterday) through +28.
    ((-WINDOW_DAYS_BACK)..(WINDOW_DAYS - WINDOW_DAYS_BACK))
        .map(|off| civil_date(today_epoch_days + off))
        .collect()
}

pub fn civil_date(epoch_days: i64) -> String {
    let z = epoch_days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn today_epoch_days() -> i64 {
    now_secs().div_euclid(86_400)
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Encode an airDateTime ("2026-10-13T02:30:00Z") as the capture's
/// starttime ("2026-10-13 02:30:00"). Off-shape inputs fall back to the
/// day column value at midnight so a malformed timestamp can't silently
/// lose the row.
pub fn airdatetime_to_starttime(air: &str, day_fallback: &str) -> String {
    let bytes = air.as_bytes();
    if air.len() >= 20 && bytes[4] == b'-' && bytes[7] == b'-' && bytes[10] == b'T' {
        format!("{} {}", &air[..10], &air[11..19])
    } else {
        format!("{} 00:00:00", day_fallback)
    }
}

/// The series pointer for an EPISODE program id: EP063463760001 →
/// SH063463760000. Non-EP ids (movies, series rows) → None, matching the
/// capture (MV… row's program_supplemental IS NULL on the bench).
pub fn series_program_id(ep_id: &str) -> Option<String> {
    let b = ep_id.as_bytes();
    if ep_id.len() >= 12 && b[0] == b'E' && b[1] == b'P' {
        Some(format!("SH{}0000", &ep_id[2..10]))
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// capture DB helpers
// ---------------------------------------------------------------------------

pub(crate) fn open_db(path: &Path) -> Result<Connection, String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("capture dir: {e}"))?;
    }
    let con = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
    )
    .map_err(|e| format!("open capture DB: {e}"))?;
    // The server cron may hold the capture while the app writes (and the
    // reader-side sd_epg holds read handles during guide reads). Waiting
    // beats failing; grabbed tables are per-day transactional anyway.
    con.busy_timeout(Duration::from_secs(30))
        .map_err(|e| format!("busy_timeout: {e}"))?;
    ensure_schema(&con)?;
    Ok(con)
}

/// Create (only on a fresh DB) the exact capture schema; CREATE IF NOT
/// EXISTS is a no-op against a grabber-produced DB.
fn ensure_schema(con: &Connection) -> Result<(), String> {
    for ddl in [
        "CREATE TABLE IF NOT EXISTS settings (tag varchar(256) not null primary key, value varchar(256))",
        "CREATE TABLE IF NOT EXISTS lineups (lineup varchar(128) not null primary key, name varchar(128) not null, location varchar(128) not null, transport varchar(64) not null, downloaded datetime not null default '1970-01-01 00:00:00', modified datetime not null default '1970-01-01 00:00:00', new_channels_selected integer not null default 1, details blob not null)",
        "CREATE TABLE IF NOT EXISTS stations (station varchar(128) not null primary key, details blob not null)",
        "CREATE TABLE IF NOT EXISTS channels (lineup varchar(128) not null, station varchar(128) not null, channum varchar(128) not null default '', selected integer not null default 1, details blob not null)",
        "CREATE INDEX IF NOT EXISTS channels_index_lineup_station on channels (lineup, station)",
        "CREATE TABLE IF NOT EXISTS schedules (station varchar(128) not null, day date not null, starttime datetime not null, duration integer not null, program varchar(128) not null, program_hash varchar(64) not null, details blob not null, primary key (station, day, starttime, duration))",
        "CREATE INDEX IF NOT EXISTS schedules_index_station_starttime on schedules (station, starttime)",
        "CREATE INDEX IF NOT EXISTS schedules_index_program on schedules (program)",
        "CREATE TABLE IF NOT EXISTS schedules_hash (station varchar(128) not null, day date not null, hash varchar(64) not null, primary key (station, day))",
        "CREATE INDEX IF NOT EXISTS schedules_hash_index_hash on schedules_hash (hash)",
        "CREATE TABLE IF NOT EXISTS stations_schedules_hash (station varchar(128) not null, day date not null, hash varchar(64) not null, details blob not null, primary key(station, day))",
        "CREATE INDEX IF NOT EXISTS stations_schedules_hash_index_hash on stations_schedules_hash (hash)",
        "CREATE TABLE IF NOT EXISTS programs (program varchar(128) not null primary key, hash varchar(64) not null, details blob not null, program_supplemental varchar(128), downloaded datetime not null default '1970-01-01 00:00:00')",
        "CREATE INDEX IF NOT EXISTS programs_index_downloaded on programs(downloaded)",
        "CREATE INDEX IF NOT EXISTS programs_index_program_supplemental on programs(program_supplemental)",
    ] {
        con.execute(ddl, [])
            .map_err(|e| format!("capture schema: {e}"))?;
    }
    con.execute(
        "INSERT OR IGNORE INTO settings (tag, value) VALUES ('version', '2')",
        [],
    )
    .map_err(|e| format!("settings version: {e}"))?;
    Ok(())
}

/// Linked = the capture (if it exists) records SD account credentials, as
/// the grabber's --configure does.
pub fn linked(db_path: &Path) -> Result<bool, String> {
    if !db_path.exists() {
        return Ok(false);
    }
    let con = open_read_only(db_path)?;
    let has = con
        .query_row(
            "SELECT COUNT(*) FROM settings WHERE tag IN ('username','passwordhash')
             AND TRIM(COALESCE(value,'')) <> ''",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0);
    Ok(has >= 2)
}

fn open_read_only(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("open: {e}"))
}

pub(crate) fn settings_get(con: &Connection, tag: &str) -> Option<String> {
    con.query_row("SELECT value FROM settings WHERE tag = ?1", [tag], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .map(|v| v.trim().to_string())
    .filter(|v| !v.is_empty())
}

pub(crate) fn settings_set(con: &Connection, tag: &str, value: &str) -> Result<(), String> {
    con.execute(
        "INSERT INTO settings (tag, value) VALUES (?1, ?2)
         ON CONFLICT(tag) DO UPDATE SET value = ?2",
        rusqlite::params![tag, value],
    )
    .map_err(|e| format!("settings {tag}: {e}"))?;
    Ok(())
}

/// Capture-era UTC stamp, produced by SQLite itself so there is exactly one
/// clock in the system (AGENTS.md lesson: never trust machine-local time).
fn sqlite_now(con: &Connection) -> String {
    con.query_row("SELECT strftime('%Y-%m-%d %H:%M:%S','now')", [], |r| {
        r.get(0)
    })
    .unwrap_or_else(|_| "1970-01-01 00:00:00".to_string())
}

// ---------------------------------------------------------------------------
// SD API
// ---------------------------------------------------------------------------

pub(crate) fn http_client() -> Client {
    Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(90))
        .build()
        .expect("static http client")
}

/// One REST call with the SD conventions: Token header, retry on HTTP 5xx /
/// 202 / body codes 7100 (queued) & 6001 (lazy), parsed JSON out.
pub(crate) fn api_call(
    http: &Client,
    token: &str,
    method: reqwest::Method,
    url: &str,
    body: Option<Json>,
) -> Result<Json, String> {
    let mut attempt = 0u32;
    loop {
        let mut req = http.request(method.clone(), url).header("Token", token);
        if let Some(b) = &body {
            // reqwest here has no "json" feature — send the JSON bytes with
            // the content-type header explicitly instead.
            req = req
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(serde_json::to_vec(b).map_err(|e| format!("SD body: {e}"))?);
        }
        let resp = req
            .send()
            .map_err(|e| format!("SD request {method} {url}: {e}"))?;
        let code = resp.status().as_u16();
        let text = resp.text().map_err(|e| format!("SD read {url}: {e}"))?;
        if code == 200 {
            return serde_json::from_str(&text)
                .map_err(|e| format!("SD response not JSON ({url}): {e}"));
        }
        let parsed: Json = serde_json::from_str(&text).unwrap_or(Json::Null);
        let inner = parsed
            .get("code")
            .and_then(|c| c.as_i64())
            .or_else(|| {
                parsed
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(|e| e.get("code"))
                    .and_then(|c| c.as_i64())
            })
            .unwrap_or(0);
        if !(code >= 500 || code == 202 || inner == 7100 || inner == 6001) || attempt >= MAX_RETRIES
        {
            let msg = parsed.get("message").and_then(|m| m.as_str()).unwrap_or("");
            return Err(format!("SD API error (HTTP {code}): {msg}"));
        }
        attempt += 1;
        std::thread::sleep(Duration::from_secs(2 * u64::from(attempt)));
    }
}

/// The capture's session token: the stored one while `/status` accepts it,
/// else a fresh login written back into the settings. Shared by the guide grab
/// and the artwork fetch so both reuse the same 24 h session.
pub(crate) fn session_token(con: &Connection, http: &Client) -> Result<String, String> {
    let username = settings_get(con, "username").ok_or("no SD username in the capture")?;
    let password_hash = settings_get(con, "passwordhash").ok_or("no SD password in the capture")?;
    if let Some(stored) = settings_get(con, "token")
        .as_deref()
        .and_then(parse_token_setting)
    {
        if api_call(
            http,
            &stored,
            reqwest::Method::GET,
            &format!("{REST_URL}/status"),
            None,
        )
        .is_ok()
        {
            return Ok(stored);
        }
    }
    let token = login(http, &username, &password_hash)?;
    settings_set(con, "token", &format!("{token} {}", now_secs()))?;
    Ok(token)
}

/// Username + sha1(password) → session token. Splits out so link-time
/// validation can show the exact API rejection to the user.
pub fn login(http: &Client, username: &str, password_hash: &str) -> Result<String, String> {
    let body = json!({"username": username, "password": password_hash});
    let v = api_call(
        http,
        "",
        reqwest::Method::POST,
        &format!("{REST_URL}/token"),
        Some(body),
    )?;
    v.get("token")
        .and_then(|t| t.as_str())
        .map(str::to_string)
        .ok_or_else(|| {
            format!(
                "SD rejected the login: {}",
                v.get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("(no message)")
            )
        })
}

// ---------------------------------------------------------------------------
// the grab
// ---------------------------------------------------------------------------

/// Row of the /schedules/md5 delta: (station, day, md5).
type Md5Delta = (String, String, String);

fn grab_impl(con: &Connection, http: &Client) -> Result<(), String> {
    // Token: probe the stored one; on any failure, login fresh and store it.
    patch_status(|s| s.phase = Some("login".into()));
    let token = session_token(con, http)?;

    // /status → the account's lineup envelope drives what gets refreshed.
    let status = api_call(
        http,
        &token,
        reqwest::Method::GET,
        &format!("{REST_URL}/status"),
        None,
    )?;
    // The SD JSON API puts lineups at the top level of /status; older
    // shapes nested them under account.
    let account_lineups = status
        .get("lineups")
        .or_else(|| status.get("account").and_then(|a| a.get("lineups")))
        .cloned()
        .ok_or("SD /status carried no lineups")?;

    patch_status(|s| s.phase = Some("lineups".into()));
    refresh_lineups(con, http, &token, &account_lineups)?;

    patch_status(|s| s.phase = Some("schedules".into()));
    let days = grab_window(today_epoch_days());
    let mut changed = changed_by_md5(con, http, &token, &days)?;
    changed.sort();
    changed.dedup();
    refresh_schedules(con, http, &token, changed)?;

    patch_status(|s| s.phase = Some("programs".into()));
    let now = &sqlite_now(con);
    refresh_programs(con, http, &token, now)?;

    // Prune schedules older than the window (the capture accumulates;
    // readers filter their own windows, but rows past the 30-day guide
    // horizon are dead weight the viewers' COUNT(*) queries still pay for).
    let oldest = &days[0];
    con.execute(
        "DELETE FROM schedules WHERE day < ?1",
        rusqlite::params![oldest],
    )
    .map_err(|e| format!("schedule prune: {e}"))?;

    Ok(())
}

/// Upsert lineups/stations/channels for every account lineup.
fn refresh_lineups(
    con: &Connection,
    http: &Client,
    token: &str,
    account_lineups: &Json,
) -> Result<(), String> {
    let entries = account_lineups.as_array().cloned().unwrap_or_default();
    if entries.is_empty() {
        return Err("SD account has no lineups (is the subscription active?)".into());
    }
    for entry in entries {
        let lineup = entry
            .get("lineup")
            .or_else(|| entry.get("lineupID"))
            .and_then(|s| s.as_str())
            .unwrap_or("");
        if lineup.is_empty() {
            continue;
        }
        let map = api_call(
            http,
            token,
            reqwest::Method::GET,
            &format!("{REST_URL}/lineups/{lineup}"),
            None,
        )?;

        // lineups row: name/location/transport columns carry the capture's
        // shape; details holds the /status envelope verbatim (bench match).
        con.execute(
            "INSERT INTO lineups (lineup, name, location, transport, downloaded, modified, new_channels_selected, details)
             VALUES (?1,?2,?3,?4, strftime('%Y-%m-%d %H:%M:%S','now'), strftime('%Y-%m-%d %H:%M:%S','now'), 1, ?5)
             ON CONFLICT(lineup) DO UPDATE SET name=?2, location=?3, transport=?4,
               downloaded=strftime('%Y-%m-%d %H:%M:%S','now'), details=?5",
            rusqlite::params![
                lineup,
                entry.get("name").and_then(|s| s.as_str()).unwrap_or(""),
                entry.get("location").and_then(|s| s.as_str()).unwrap_or(""),
                entry.get("transport").and_then(|s| s.as_str()).unwrap_or(""),
                entry.to_string(),
            ],
        )
        .map_err(|e| format!("lineups upsert {lineup}: {e}"))?;

        let empty = Vec::<Json>::new();
        let map_entries = map
            .get("map")
            .and_then(|m| m.as_array())
            .cloned()
            .unwrap_or(empty.clone());
        let stations_entries = map
            .get("stations")
            .and_then(|m| m.as_array())
            .cloned()
            .unwrap_or(empty);

        // channels: NO unique constraint (verified) — a refresh must replace
        // the lineup's rows or they double every grab. Unit transaction.
        con.execute("BEGIN IMMEDIATE", [])
            .map_err(|e| e.to_string())?;
        let result = (|| -> Result<(), String> {
            con.execute(
                "DELETE FROM channels WHERE lineup = ?1",
                rusqlite::params![lineup],
            )
            .map_err(|e| format!("channels delete {lineup}: {e}"))?;
            for ch in &map_entries {
                let station = ch.get("stationID").and_then(|s| s.as_str()).unwrap_or("");
                if station.is_empty() {
                    continue;
                }
                con.execute(
                    "INSERT INTO channels (lineup, station, channum, selected, details) VALUES (?1,?2,?3,1,?4)",
                    rusqlite::params![
                        lineup,
                        station,
                        ch.get("channel").and_then(|s| s.as_str()).unwrap_or(""),
                        ch.to_string(),
                    ],
                )
                .map_err(|e| format!("channels insert {lineup}/{station}: {e}"))?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => {
                let _ = con.execute("COMMIT", []).map_err(|e| e.to_string())?;
            }
            Err(e) => {
                let _ = con.execute("ROLLBACK", []);
                return Err(e);
            }
        }

        // stations: PK upsert, idempotent across lineups.
        for st in &stations_entries {
            let id = st.get("stationID").and_then(|s| s.as_str()).unwrap_or("");
            if id.is_empty() {
                continue;
            }
            con.execute(
                "INSERT INTO stations (station, details) VALUES (?1,?2)
                 ON CONFLICT(station) DO UPDATE SET details=?2",
                rusqlite::params![id, st.to_string()],
            )
            .map_err(|e| format!("stations upsert {id}: {e}"))?;
        }
    }
    Ok(())
}

/// Probe every station's per-day md5 stamp; return (station, day, md5)
/// only for days whose window position matters.
fn changed_by_md5(
    con: &Connection,
    http: &Client,
    token: &str,
    days: &[String],
) -> Result<Vec<Md5Delta>, String> {
    let stations: Vec<String> = {
        let mut stmt = con
            .prepare("SELECT DISTINCT station FROM channels WHERE selected = 1")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            out.push(r.get::<_, String>(0).map_err(|e| e.to_string())?);
        }
        out
    };

    // Stamps already captured: a day whose md5 we hold is up to date. Without
    // this every grab refetched all ~60k station-days in the window, which is
    // both slow and rude to the SD queue.
    let captured: std::collections::HashMap<(String, String), String> = {
        let mut stmt = con
            .prepare("SELECT station, day, hash FROM schedules_hash")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut out = std::collections::HashMap::new();
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            out.insert(
                (
                    r.get::<_, String>(0).map_err(|e| e.to_string())?,
                    r.get::<_, String>(1).map_err(|e| e.to_string())?,
                ),
                r.get::<_, String>(2).map_err(|e| e.to_string())?,
            );
        }
        out
    };

    let mut deltas: Vec<Md5Delta> = Vec::new();
    for want in stations.chunks(MD5_CHUNK) {
        let body: Vec<Json> = want.iter().map(|s| json!({"stationID": s})).collect();
        let reply = api_call(
            http,
            token,
            reqwest::Method::POST,
            &format!("{REST_URL}/schedules/md5"),
            Some(Json::Array(body)),
        )?;
        let Some(obj) = reply.as_object() else {
            continue;
        };
        for (station, dates) in obj {
            let Some(dates) = dates.as_object() else {
                continue;
            };
            for (date, info) in dates {
                // Only in-window days carry an md5 (code 0 = OK).
                if info.get("code").and_then(|c| c.as_i64()).unwrap_or(0) != 0 {
                    continue;
                }
                let Some(md5) = info.get("md5").and_then(|s| s.as_str()) else {
                    continue;
                };
                if !days.iter().any(|d| d == date) {
                    continue;
                }
                if captured
                    .get(&(station.clone(), date.clone()))
                    .is_some_and(|held| held == md5)
                {
                    continue;
                }
                deltas.push((station.clone(), date.clone(), md5.to_string()));
            }
        }
    }
    Ok(deltas)
}

/// Fetch schedules rows for the days whose md5 no longer matches the
/// capture stamps.
fn refresh_schedules(
    con: &Connection,
    http: &Client,
    token: &str,
    deltas: Vec<Md5Delta>,
) -> Result<(), String> {
    // A stale stamp that vanished from /md5 can't happen within the window
    // (SD answers per requested day), so no hash pruning is required here.
    use std::collections::BTreeMap;
    let mut per_day: Vec<(String, String)> = deltas
        .iter()
        .map(|(s, d, _)| (s.clone(), d.clone()))
        .collect();
    per_day.sort();
    per_day.dedup();
    if per_day.is_empty() {
        return Ok(());
    }

    // Per-station {stationID, date: [days...]} bodies; SD wants the days
    // grouped, but a single (station, day) request per response element is
    // also accepted and keeps the delta bookkeeping exact. Pack the requests
    // by station-day BUDGET, not by station count: 1000 stations × 30 days is
    // a ~140 MB reply the client times out on (bench 2026-10-19: 1800
    // station-days ≈ 14 MB / 2.3 s), so a cold 30-day grab of ~2k stations
    // becomes ~120 small requests instead of 3 unusable ones.
    let mut by_station: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (s, d) in per_day {
        by_station.entry(s).or_default().push(d);
    }
    let wanted: usize = by_station.values().map(|days| days.len()).sum();
    let mut batches: Vec<Vec<Json>> = Vec::new();
    let mut batch: Vec<Json> = Vec::new();
    let mut batch_days = 0usize;
    for (station, date) in by_station {
        if batch_days > 0 && batch_days + date.len() > SCHEDULE_DAYS_PER_REQUEST {
            batches.push(std::mem::take(&mut batch));
            batch_days = 0;
        }
        batch_days += date.len();
        batch.push(json!({"stationID": station, "date": date}));
    }
    if !batch.is_empty() {
        batches.push(batch);
    }
    let mut written = 0usize;
    for body in &batches {
        let reply = api_call(
            http,
            token,
            reqwest::Method::POST,
            &format!("{REST_URL}/schedules"),
            Some(Json::Array(body.to_vec())),
        )?;
        let Some(envelopes) = reply.as_array() else {
            continue;
        };
        for envelope in envelopes {
            let code = envelope.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
            if code != 0 {
                continue; // e.g. 7100 already retried; 3101 = no data that day
            }
            let station = envelope
                .get("stationID")
                .and_then(|s| s.as_str())
                .unwrap_or("");
            let Some((day, md5)) = schedule_envelope_day(envelope) else {
                continue;
            };
            if station.is_empty() {
                continue;
            }
            write_schedule_day(con, station, &day, &md5, envelope)?;
            written += 1;
        }
    }
    // Deltas came in and not one day landed: the reply shape changed under us
    // (the 2026-10-18 regression skipped every envelope yet reported success,
    // leaving an empty guide). Fail loudly instead of stamping a fresh grab.
    if written == 0 {
        return Err(format!(
            "SD returned no schedule days for {} changed station-days",
            wanted
        ));
    }
    Ok(())
}

/// The (day, md5) a `/schedules` envelope covers.
///
/// SD 20141201 answers one envelope per (station, day) carrying
/// `metadata:{startDate, md5}`; the older shape put `date`/`MD5` at the top
/// level. Both are accepted, because the grab must work against either.
/// Bench 2026-10-18: reading only `date` silently discarded every envelope.
pub fn schedule_envelope_day(envelope: &Json) -> Option<(String, String)> {
    let day = envelope
        .get("date")
        .and_then(|d| d.as_str())
        .or_else(|| {
            envelope
                .get("metadata")
                .and_then(|m| m.get("startDate"))
                .and_then(|d| d.as_str())
        })
        .map(|d| d.split('T').next().unwrap_or("").to_string())
        .unwrap_or_default();
    if day.is_empty() {
        return None;
    }
    let md5 = envelope
        .get("MD5")
        .and_then(|m| m.as_str())
        .or_else(|| {
            envelope
                .get("metadata")
                .and_then(|m| m.get("md5"))
                .and_then(|m| m.as_str())
        })
        .unwrap_or("")
        .to_string();
    Some((day, md5))
}

/// Replace one (station, day) atomically: per-day DELETE + inserts + both
/// hash stamps. The readers never see a half-written day.
fn write_schedule_day(
    con: &Connection,
    station: &str,
    day: &str,
    md5: &str,
    envelope: &Json,
) -> Result<(), String> {
    con.execute("BEGIN IMMEDIATE", [])
        .map_err(|e| e.to_string())?;
    let result = (|| -> Result<(), String> {
        con.execute(
            "DELETE FROM schedules WHERE station = ?1 AND day = ?2",
            rusqlite::params![station, day],
        )
        .map_err(|e| format!("schedules delete: {e}"))?;
        if let Some(rows) = envelope.get("programs").and_then(|p| p.as_array()) {
            let mut ins = con
                .prepare(
                    "INSERT INTO schedules (station, day, starttime, duration, program, program_hash, details)
                     VALUES (?1,?2,?3,?4,?5,?6,?7)",
                )
                .map_err(|e| format!("schedules prepare: {e}"))?;
            for row in rows {
                let program = row.get("programID").and_then(|s| s.as_str()).unwrap_or("");
                let air = row
                    .get("airDateTime")
                    .and_then(|s| s.as_str())
                    .unwrap_or("");
                let duration = row.get("duration").and_then(|d| d.as_i64()).unwrap_or(0);
                let entry_md5 = row.get("md5").and_then(|s| s.as_str()).unwrap_or("");
                if program.is_empty() || air.is_empty() || duration == 0 {
                    continue;
                }
                ins.execute(rusqlite::params![
                    station,
                    day,
                    airdatetime_to_starttime(air, day),
                    duration,
                    program,
                    entry_md5,
                    row.to_string(),
                ])
                .map_err(|e| format!("schedules insert {station}/{day}: {e}"))?;
            }
        }
        // schedule-day stamps mirror the capture (hash column in both
        // tables; details stores the md5 envelope verbatim).
        con.execute(
            "INSERT INTO schedules_hash (station, day, hash) VALUES (?1,?2,?3)
             ON CONFLICT(station, day) DO UPDATE SET hash=?3",
            rusqlite::params![station, day, md5],
        )
        .map_err(|e| format!("schedules_hash: {e}"))?;
        con.execute(
            "INSERT INTO stations_schedules_hash (station, day, hash, details) VALUES (?1,?2,?3,?4)
             ON CONFLICT(station, day) DO UPDATE SET hash=?3, details=?4",
            rusqlite::params![station, day, md5, envelope.to_string()],
        )
        .map_err(|e| format!("stations_schedules_hash: {e}"))?;
        Ok(())
    })();
    match result {
        Ok(()) => {
            let _ = con.execute("COMMIT", []).map_err(|e| e.to_string())?;
        }
        Err(e) => {
            let _ = con.execute("ROLLBACK", []);
            return Err(e);
        }
    }
    Ok(())
}

/// Program metadata. Self-healing rule (mirrors the grabber): every
/// schedule-referenced episode/must have details; anything missing or
/// blank-details gets fetched, whether from this grab's delta or an older
/// interrupted run. Idempotent across grabs (rows exist → nothing to do).
fn refresh_programs(con: &Connection, http: &Client, token: &str, now: &str) -> Result<(), String> {
    let needed: Vec<String> = {
        let mut stmt = con
            .prepare(
                "SELECT DISTINCT s.program FROM schedules s
                 LEFT JOIN programs p ON p.program = s.program
                 WHERE p.program IS NULL OR TRIM(COALESCE(p.details,'')) = ''",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            out.push(r.get::<_, String>(0).map_err(|e| e.to_string())?);
        }
        out.sort();
        out
    };
    for ids in needed.chunks(PROGRAM_CHUNK) {
        let body: Vec<Json> = ids.iter().map(|id| json!(id)).collect();
        let reply = api_call(
            http,
            token,
            reqwest::Method::POST,
            &format!("{REST_URL}/programs"),
            Some(Json::Array(body)),
        )?;
        let Some(obj) = reply.as_array() else {
            continue;
        };
        for item in obj {
            let pid = item.get("programID").and_then(|s| s.as_str()).unwrap_or("");
            if pid.is_empty() {
                continue;
            }
            con.execute(
                "INSERT INTO programs (program, hash, details, program_supplemental, downloaded)
                 VALUES (?1,?2,?3,?4,?5)
                 ON CONFLICT(program) DO UPDATE SET hash=?2, details=?3, program_supplemental=?4, downloaded=?5",
                rusqlite::params![
                    pid,
                    item.get("md5").and_then(|s| s.as_str()).unwrap_or(""),
                    item.to_string(),
                    series_program_id(pid).unwrap_or_default(),
                    now,
                ],
            )
            .map_err(|e| format!("programs upsert {pid}: {e}"))?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// spawn / schedule
// ---------------------------------------------------------------------------

/// Start a grab on a worker thread. Returns false when one is already
/// running (the stat/refresh gate for double-clicks and cron jitter).
pub fn spawn_grab() -> bool {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return false;
    }
    std::thread::spawn(|| {
        patch_status(|s| {
            s.running = true;
            s.phase = Some("starting".into());
            s.error = None;
        });
        let outcome = (|| -> Result<(), String> {
            let con = open_db(&default_db_path())?;
            let http = http_client();
            grab_impl(&con, &http)
        })();
        match &outcome {
            Ok(()) => clear_failure(),
            Err(e) => {
                eprintln!("[sd_client] grab failed: {e}");
                note_failure(e);
            }
        }
        let _ = set_last_downloaded(outcome.is_ok());
        // The success stamp is the one the capture's settings just recorded
        // (SQLite clock) so the About panel and the scheduler agree.
        let ok_stamp = if outcome.is_ok() {
            Connection::open_with_flags(&default_db_path(), OpenFlags::SQLITE_OPEN_READ_ONLY)
                .ok()
                .and_then(|c| settings_get(&c, "last_client_grab"))
        } else {
            None
        };
        RUNNING.store(false, Ordering::SeqCst);
        // single final event: phase cleared, running=false so pending UI
        // polls stop (the atomic above is what grab_status reports).
        patch_status(|s| match outcome {
            Ok(()) => {
                s.phase = None;
                s.ok = ok_stamp.clone();
                s.error = None;
                s.failed_at = None;
                s.running = false;
            }
            Err(e) => {
                s.phase = None;
                s.error = Some(e);
                s.failed_at = Some(secs_now());
                s.running = false;
            }
        });
        // The outcome + the wait outlive this process: About keeps naming the
        // reason after a restart, and the scheduler keeps the account
        // stand-down instead of logging in again on the next launch.
        persist();
    });
    true
}

/// Stamp the capture's own downloaded marker after a grab attempt: on
/// success sd_epg's age-days pill must show fresh; on failure, DON'T touch
/// it (the honest staleness signal).
fn set_last_downloaded(success: bool) -> Result<(), String> {
    if !success {
        return Ok(());
    }
    let con = open_db(&default_db_path())?;
    con.execute(
        "INSERT INTO settings (tag, value) VALUES ('last_client_grab', strftime('%Y-%m-%d %H:%M:%S','now'))
         ON CONFLICT(tag) DO UPDATE SET value = strftime('%Y-%m-%d %H:%M:%S','now')",
        [],
    )
    .map_err(|e| format!("last_client_grab: {e}"))?;
    Ok(())
}

/// Launch catch-up + periodic re-check. Runs in the app's lifetime thread;
/// grabs run when linked and the capture is older than the token/check
/// window, skipping when one is already running.
pub fn spawn_scheduler() {
    // Before the first tick: adopt the previous process's failure and wait.
    restore_state();
    std::thread::spawn(|| loop {
        let path = default_db_path();
        // A refused or failing grab must not re-login on every tick: the
        // backoff `note_failure` recorded is checked here, and the wait it
        // names is what About shows beside the error.
        let waiting = next_auto_grab()
            .map(|t| t > secs_now())
            .unwrap_or(false);
        let do_grab = !waiting && linked(&path).unwrap_or(false) && capture_is_stale(&path);
        if do_grab {
            eprintln!("[sd_client] launch/periodic catch-up grab starting");
            spawn_grab();
            // Give catch-up space before the next check tick.
            std::thread::sleep(Duration::from_secs(120));
        }
        std::thread::sleep(Duration::from_secs(15 * 60));
    });
}

/// Staleness in the capture's OWN clock frame (identical SQL to the About
/// pill's age computation): MAX(downloaded) aged against strftime('now').
/// No DB / no stamp → stale.
fn capture_is_stale(path: &Path) -> bool {
    let Ok(con) = open_read_only(path) else {
        return true;
    };
    con.query_row(
        "SELECT (CAST(strftime('%s','now') AS INTEGER)
                  - CAST(strftime('%s', MAX(downloaded) || ' +00:00') AS INTEGER)) / 3600
         FROM lineups",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map(|hours| hours >= 24)
    .unwrap_or(true)
}

// ---------------------------------------------------------------------------
// linking (About-panel credential entry)
// ---------------------------------------------------------------------------

/// Validate credentials against SD (real login), then persist them in the
/// capture exactly like the grabber's --configure does (username +
/// passwordhash; never the raw password), clear the old session token, and
/// start a grab. Returns Err(err) with the API's rejection text.
pub fn link_account(username: &str, password: &str) -> Result<(), String> {
    let username = username.trim();
    if username.is_empty() || password.is_empty() {
        return Err("enter a Schedules Direct username and password".into());
    }
    let hash = password_hash_hex(password);
    let http = http_client();
    // Validation IS the login; the token is kept out of the store here so
    // a stolen screen recording can't replay it (the grab re-logins).
    login(&http, username, &hash)?;
    let con = open_db(&default_db_path())?;
    settings_set(&con, "username", username)?;
    settings_set(&con, "passwordhash", &hash)?;
    // Old session for a previous account must not ride along.
    con.execute(
        "INSERT INTO settings (tag, value) VALUES ('token', '')
         ON CONFLICT(tag) DO UPDATE SET value = ''",
        [],
    )
    .map_err(|e| format!("token clear: {e}"))?;
    drop(con);
    spawn_grab();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_grab_and_its_wait_survive_a_restart() {
        // The file the next process reads: the reason the capture stopped and
        // the wait SD asked for must both come back, or a deploy re-logins on
        // its first tick and About has nothing to say about the failure.
        let path = std::env::temp_dir().join(format!(
            "thedorey-sd-grab-state-{}.json",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        assert!(load_state_from(&path).is_none(), "no file, nothing adopted");

        let refused = "SD API error (HTTP 400): Access to account via JSON has been disabled.";
        let mem = GrabMemory {
            ok: Some("2026-10-20 09:00:00".into()),
            error: Some(refused.into()),
            retry_at: Some(secs_now() + ACCOUNT_REFUSAL_RETRY_SECS),
            failed_at: Some(secs_now()),
        };
        save_state_to(&path, &mem);
        let back = load_state_from(&path).expect("the state round-trips");
        assert_eq!(back.error.as_deref(), Some(refused));
        assert_eq!(back.ok.as_deref(), Some("2026-10-20 09:00:00"));
        assert_eq!(back.failed_at, mem.failed_at);
        assert!(back.retry_at.unwrap() > secs_now() + GRAB_RETRY_SECS);
        // A refused account is still recognised after the round trip, so the
        // restored wait cannot be upgraded/downgraded by re-noting it.
        assert!(is_account_refusal(back.error.as_deref().unwrap()));
        // A corrupt file is "no memory", never a panic and never a grab gate.
        std::fs::write(&path, "{not json").unwrap();
        assert!(load_state_from(&path).is_none());
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn account_refusals_stand_down_for_a_day_and_transient_faults_do_not() {
        // The bench's real failure (2026-10-28): the account's JSON access was
        // disabled, so every retry is a guaranteed rejection.
        assert!(is_account_refusal(
            "SD API error (HTTP 400): Access to account via JSON has been disabled."
        ));
        assert!(is_account_refusal("SD API error (HTTP 403): account inactive"));
        assert!(is_account_refusal("SD API error (HTTP 400): bad username/password"));
        // A network fault or a 5xx is worth retrying sooner.
        assert!(!is_account_refusal("SD request GET /status: connection reset by peer"));
        assert!(!is_account_refusal("SD API error (HTTP 503): try again later"));

        clear_failure();
        assert_eq!(next_auto_grab(), None);
        note_failure("SD API error (HTTP 400): Access to account via JSON has been disabled.");
        let refused = next_auto_grab().expect("a refusal records a wait");
        assert!(refused - secs_now() >= ACCOUNT_REFUSAL_RETRY_SECS - 5);
        assert!(refused > secs_now() + GRAB_RETRY_SECS);

        clear_failure();
        note_failure("SD request GET /status: connection reset by peer");
        let transient = next_auto_grab().expect("a fault records a wait");
        assert!(transient - secs_now() <= GRAB_RETRY_SECS);
        clear_failure();
    }

    #[test]
    fn password_hash_is_uppercase_hex_sha1() {
        // sha1("abc") = a9993e364706816aba3e25717850c26c9cd0d89d
        assert_eq!(
            password_hash_hex("abc"),
            "A9993E364706816ABA3E25717850C26C9CD0D89D"
        );
    }

    #[test]
    fn token_setting_splits_the_hash_part() {
        // Bench shape: even a nonsense second token column (not an epoch)
        // must not matter — only the hash is used and then probe-verified.
        assert_eq!(
            parse_token_setting("a9432c05dd43 1792006"),
            Some("a9432c05dd43".into())
        );
        assert_eq!(parse_token_setting("deadbeef"), Some("deadbeef".into()));
        assert_eq!(parse_token_setting(""), None);
        assert_eq!(parse_token_setting("no!hex"), None);
        assert_eq!(parse_token_setting("  "), None);
    }

    #[test]
    fn grab_window_is_30_days_starting_yesterday() {
        // 2026-10-15 == epoch days 20741 (20454 for 2026-01-01 + 287;
        // cross-checked against the leap-year anchors below).
        let window = grab_window(20_741);
        assert_eq!(window.len(), 30);
        assert_eq!(window[0], "2026-10-14"); // yesterday
        assert_eq!(window[29], "2026-11-12"); // +28 (Oct 15 + 28 d = Nov 12)
    }

    #[test]
    fn civil_date_extremes_hold() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(1), "1970-01-02");
        assert_eq!(civil_date(19_723), "2024-01-01"); // leap-year boundary
        assert_eq!(civil_date(19_724), "2024-01-02");
        assert_eq!(civil_date(-1), "1969-12-31");
    }

    #[test]
    fn airdatetime_becomes_capture_wall_time() {
        assert_eq!(
            airdatetime_to_starttime("2026-10-13T02:30:00Z", "2026-10-13"),
            "2026-10-13 02:30:00"
        );
        // Malformed → the day at midnight (row survives, never silently drops).
        assert_eq!(
            airdatetime_to_starttime("garbage", "2026-10-13"),
            "2026-10-13 00:00:00"
        );
    }

    #[test]
    fn schedule_envelope_day_reads_both_sd_shapes() {
        // Current shape (bench 2026-10-18): no top-level date/MD5 at all —
        // reading only `date` skipped every envelope and the grab wrote an
        // empty guide while reporting success.
        let current = serde_json::json!({
            "stationID": "100524",
            "metadata": {
                "modified": "2026-10-17T10:40:18Z",
                "hash": "78ea0c40d333acf985caedf4f448b33c",
                "md5": "eOoMQNMzrPmFyu309EizPA",
                "startDate": "2026-10-19"
            },
            "programs": []
        });
        assert_eq!(
            schedule_envelope_day(&current),
            Some((
                "2026-10-19".to_string(),
                "eOoMQNMzrPmFyu309EizPA".to_string()
            ))
        );
        // Legacy shape keeps working (date may carry a time suffix).
        let legacy = serde_json::json!({
            "stationID": "100524",
            "date": "2026-10-19T00:00:00Z",
            "MD5": "legacyHash==",
            "programs": []
        });
        assert_eq!(
            schedule_envelope_day(&legacy),
            Some(("2026-10-19".to_string(), "legacyHash==".to_string()))
        );
        // No day in either place → skip (never guess a day).
        assert_eq!(
            schedule_envelope_day(&serde_json::json!({"stationID": "1"})),
            None
        );
    }

    #[test]
    fn series_pointer_maps_episodes_only() {
        assert_eq!(
            series_program_id("EP063463760001"),
            Some("SH063463760000".into())
        );
        assert_eq!(series_program_id("MV000337110000"), None);
        assert_eq!(series_program_id("SH000191120000"), None);
        assert_eq!(series_program_id("EPshort"), None);
    }

    /// Live check of the envelope parsing that broke the guide: two real
    /// station-days are requested from the SD API and must land in the
    /// capture tables. Runs on a COPY of the user's capture (credentials
    /// only), so their guide is untouched and the request stays small.
    /// Ignored by default:
    ///   cargo test --lib sd_live_schedules -- --ignored --test-threads=1
    #[test]
    #[ignore = "live: needs a linked SD account + network"]
    fn live_schedules_reply_lands_rows() {
        let src = default_db_path();
        if !src.exists() || !linked(&src).unwrap_or(false) {
            eprintln!("skipped: no linked capture at {}", src.display());
            return;
        }
        let dir = std::env::temp_dir().join(format!("sd-live-sched-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("SchedulesDirect.DB");
        std::fs::copy(&src, &db).expect("copy capture");
        let con = open_db(&db).expect("open capture copy");
        con.execute("DELETE FROM schedules", []).unwrap();
        con.execute("DELETE FROM schedules_hash", []).unwrap();

        let username = settings_get(&con, "username").expect("username");
        let password_hash = settings_get(&con, "passwordhash").expect("passwordhash");
        let http = http_client();
        let token = login(&http, &username, &password_hash).expect("login");

        let day = civil_date(today_epoch_days());
        let stations: Vec<String> = {
            let mut stmt = con
                .prepare("SELECT DISTINCT station FROM channels WHERE selected = 1 LIMIT 2")
                .unwrap();
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            rows
        };
        assert!(!stations.is_empty(), "the capture copy lists stations");
        // Empty md5: treat as changed, which is exactly what a cold guide is.
        let deltas: Vec<Md5Delta> = stations
            .iter()
            .map(|s| (s.clone(), day.clone(), String::new()))
            .collect();
        refresh_schedules(&con, &http, &token, deltas).expect("schedules reply must be written");

        let rows: i64 = con
            .query_row("SELECT COUNT(*) FROM schedules", [], |r| r.get(0))
            .unwrap();
        assert!(rows > 0, "no airings written for {day} ({stations:?})");
        let hashes: i64 = con
            .query_row("SELECT COUNT(*) FROM schedules_hash", [], |r| r.get(0))
            .unwrap();
        assert!(
            hashes > 0,
            "day stamps must be written (md5 dedupe depends on them)"
        );
        let stamp: String = con
            .query_row("SELECT starttime FROM schedules LIMIT 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stamp.len(), 19, "capture wall time: {stamp}");
        assert_eq!(stamp.as_bytes()[10], b' ', "UTC wall time: {stamp}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
