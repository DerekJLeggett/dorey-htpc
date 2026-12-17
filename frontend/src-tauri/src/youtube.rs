// YOUTUBE — a person's OWN Google account, for searching and for playlists.
//
// Google's OAuth 2.0 for installed apps is an ordinary authorization-code flow,
// and the OTHER two sign-ins in this app (`facebook.rs`, `kroger.rs`) already
// settled the shape this codebase uses: the consent page opens in a real
// browser, the code comes back to a loopback listener on THIS host, the token is
// exchanged server-to-server from the shell, and the session file is 0600 with
// the token in it and nowhere else.
//
// Three facts make YouTube's version simpler than those two, and one makes it
// harder:
//
//  * **The redirect needs no registration.** A "Desktop app" client in the
//    Google Cloud console accepts `http://127.0.0.1:<any port>/…` from the
//    loopback flow, so the port is OURS (`THEDOREY_YOUTUBE_PORT`, 8784) and no
//    dashboard entry can ever be wrong. Facebook had to be told a fixed URI
//    character for character; here there is nothing to mistype.
//  * **No https gateway route is needed.** Google accepts the `http` loopback
//    redirect, so the kiosk's own browser can be sent straight to it — no
//    self-signed certificate to accept first, which is what made Kroger's
//    https callback awkward on a TV.
//  * **A kiosk can finish the flow in the window it is showing.** `begin`
//    returns the consent URL at once (the listener is already bound) and the
//    page navigates itself, exactly like `facebook_begin`/`kroger_cart_begin`.
//    The desktop shell does the same thing rather than launching the OS browser:
//    one code path, and the page that opened is the page you come back to.
//  * **Playback cannot be a `<video>` tag.** YouTube's terms require their own
//    player, so the page embeds the IFrame player and the shell never fetches
//    media bytes. There is no stream-extraction path here on purpose: it would
//    be a terms violation and it breaks whenever YouTube changes a signature.
//
// The SCOPE is `youtube` (read + write on the signed-in account's own data).
// Google calls that a sensitive scope: an app in "Testing" lets 100 named test
// users sign in, and public use needs verification. That is a fact about the
// console, not about this code, and `QUOTA_NOTE`/`SCOPE_NOTE` say it on the page
// instead of leaving a `403 accessNotConfigured` to be guessed at.
//
// Quota is the other limit a person will meet: `search.list` costs 100 units of
// the default 10,000 a day, so a search is a purchase (100 a day) while listing
// playlists and adding an item cost 1 and 50. `quotaExceeded` is therefore its
// own sentence, not "YouTube refused".

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::store::{now_ms, Store};

/// The OAuth client from the Google Cloud console (APIs & Services →
/// Credentials → OAuth client ID → **Desktop app**). Like Auto.dev's key and
/// Meta's pair, it is a pref because this box has no keyring; `_ENV` is the
/// deployment override for a headless box.
pub const CLIENT_ID_PREF: &str = "youtube_client_id";
pub const CLIENT_SECRET_PREF: &str = "youtube_client_secret";
const CLIENT_ID_ENV: &str = "YOUTUBE_CLIENT_ID";
const CLIENT_SECRET_ENV: &str = "YOUTUBE_CLIENT_SECRET";

/// The ANONYMOUS credential: a YouTube Data API key from the same project.
///
/// A key searches and reads public data with NO Google account, which is what
/// makes this page usable by somebody who will never sign in; a playlist lives
/// on an account and still needs the OAuth pair. Like those, it is a pref with
/// an env override for a headless box.
pub const API_KEY_PREF: &str = "youtube_api_key";
const API_KEY_ENV: &str = "THEDOREY_YOUTUBE_API_KEY";

/// The loopback port the redirect comes back to. Ours to choose — see the
/// module doc — so a box can move it if 8784 is taken.
pub const DEFAULT_PORT: u16 = 8784;
const PORT_ENV: &str = "THEDOREY_YOUTUBE_PORT";

const AUTHORIZE_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const API: &str = "https://www.googleapis.com/youtube/v3";

/// Read and write on the signed-in person's own channel: search, playlists,
/// playlist items. `access_type=offline` + `prompt=consent` are what make Google
/// hand back a REFRESH token, without which every access token (one hour) would
/// need a browser.
pub const SCOPES: &str = "https://www.googleapis.com/auth/youtube";

/// How long a person has to finish Google's consent screen.
const WAIT: Duration = Duration::from_secs(300);
const TIMEOUT: Duration = Duration::from_secs(25);
/// Renew this long before an access token runs out, so a request never races
/// the expiry it just checked.
const TOKEN_MARGIN_MS: i64 = 60_000;
pub const DEFAULT_RESULTS: u32 = 24;
pub const MAX_RESULTS: u32 = 50;

/// The two sentences the page shows about Google's console, carried in the
/// answer so a page cannot drift from the shell's own wording.
pub const SCOPE_NOTE: &str = "This app asks for the youtube scope, which is a sensitive scope: while the OAuth app is in \
Testing only the test users listed in the Google Cloud console can sign in, and anyone else needs the app verified. \
Nothing about that is this box's decision — add yourself as a test user or publish the app.";

pub const QUOTA_NOTE: &str = "YouTube counts quota, not requests: a search costs 100 units of the 10,000 a day a new \
project gets, so about a hundred searches; listing playlists costs 1 and adding one video 50. When the day is spent \
YouTube refuses every call until midnight Pacific.";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeChannel {
    pub id: String,
    pub title: String,
    pub thumbnail_url: Option<String>,
}

/// What is kept on disk. The refresh token is the load-bearing half — an access
/// token lives an hour, and the refresh token is what lets a box stay signed in
/// for months without asking again.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeSession {
    pub access_token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    pub expires_at_ms: Option<i64>,
    pub scopes: Vec<String>,
    pub channel: YoutubeChannel,
    pub signed_in_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeStatus {
    /// A client id and secret are set, so a sign-in can start.
    pub configured: bool,
    /// An anonymous API key is set, so a search needs no Google account.
    pub keyed: bool,
    /// A search can run at all: an account OR the anonymous key. Playlists need
    /// the account, which is why this is its own question and not `configured`.
    pub searchable: bool,
    pub signed_in: bool,
    pub channel: Option<YoutubeChannel>,
    pub expires_at_ms: Option<i64>,
    /// The account is still named while the credential is not — "who was signed
    /// in" and "is this token good" are different questions.
    pub expired: bool,
    pub scopes: Vec<String>,
    /// The exact URI this build sends to Google. Shown on the page because it is
    /// what the loopback flow depends on.
    pub redirect_uri: String,
    pub scope_note: String,
    pub quota_note: String,
    /// Today's estimate, so the page can warn before the press that costs it.
    pub quota: YoutubeQuota,
    pub note: Option<String>,
}

/// A sign-in that has been STARTED: the consent URL comes back immediately and
/// the listener finishes the flow on its own thread, so a page that IS the
/// screen can navigate to it and be returned to afterwards.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeBegin {
    pub authorize_url: String,
    pub redirect_uri: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeVideo {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    /// Which channel posted it — what makes a search row followable. `default`
    /// because the local history was written before this field existed.
    #[serde(default)]
    pub channel_id: String,
    pub description: String,
    pub published_at: Option<String>,
    pub thumbnail_url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeSearchPage {
    pub query: String,
    pub videos: Vec<YoutubeVideo>,
    /// What YouTube said it held (`pageInfo.totalResults`), which for a search
    /// is an estimate rather than a page count.
    pub total: u64,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubePlaylist {
    pub id: String,
    pub title: String,
    pub item_count: u32,
    pub privacy: Option<String>,
    pub thumbnail_url: Option<String>,
}

/// The one sentence a person sees when the app's own client is missing.
const NO_APP: &str =
    "No YouTube client yet — add the OAuth client id and secret (Google Cloud console → Credentials → Desktop app).";

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// The OAuth client: the deployment env first, then the page's own fields.
pub fn credentials(store: &Store) -> Option<(String, String)> {
    let id = clean(std::env::var(CLIENT_ID_ENV).ok()).or_else(|| {
        store.pref_get(CLIENT_ID_PREF).ok().flatten().and_then(|value| clean(Some(value)))
    })?;
    let secret = clean(std::env::var(CLIENT_SECRET_ENV).ok()).or_else(|| {
        store
            .pref_get(CLIENT_SECRET_PREF)
            .ok()
            .flatten()
            .and_then(|value| clean(Some(value)))
    })?;
    Some((id, secret))
}

/// Never the secret itself — the one thing an IPC answer must not contain.
pub fn configured(store: &Store) -> bool {
    credentials(store).is_some()
}

/// The anonymous credential: the deployment env first, then the page's field.
pub fn api_key(store: &Store) -> Option<String> {
    api_key_from(
        std::env::var(API_KEY_ENV).ok(),
        store.pref_get(API_KEY_PREF).ok().flatten(),
    )
}

/// The rule `api_key` applies, with both sources handed in — the deployment
/// override, else the key somebody pasted.
///
/// It is split out so a test can price the precedence without touching the
/// process environment: `std::env::set_var`/`remove_var` are unsound against
/// another thread's reads (on Windows it reallocates the environment block), and
/// a unit test that mutated it cost the ollama stub tests their second request
/// on every other run.
pub fn api_key_from(env: Option<String>, pref: Option<String>) -> Option<String> {
    clean(env).or_else(|| clean(pref))
}

pub fn keyed(store: &Store) -> bool {
    api_key(store).is_some()
}

/// Save (or clear) the API key. An empty value clears it, which is the only way
/// back to "nothing searches until a credential is added".
pub fn set_api_key(store: &Store, key: Option<String>) -> Result<bool, String> {
    match clean(key) {
        Some(key) => {
            store.pref_set(API_KEY_PREF, &key)?;
            Ok(true)
        }
        None => {
            store.pref_set(API_KEY_PREF, "")?;
            Ok(false)
        }
    }
}

/// What a SEARCH needs: an account, or the anonymous key. Whether a search can
/// run is the page's own gate, so it is answered by the shell rather than
/// guessed from `configured` (an OAuth client with nobody signed in cannot
/// search, and a key with no client can).
pub fn searchable(store: &Store, app_data: &Path) -> bool {
    keyed(store) || read_session(app_data).is_some()
}

fn port() -> u16 {
    std::env::var(PORT_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_PORT)
}

/// The exact redirect URI this build sends. An IP literal on purpose: it cannot
/// be shadowed by a hosts entry, and Google's installed-app flow expects it.
pub fn callback_uri() -> String {
    callback_uri_for(port())
}

fn callback_uri_for(port: u16) -> String {
    format!("http://127.0.0.1:{port}/youtube/callback")
}

fn urlencode(value: &str) -> String {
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

/// The consent URL. Pure, so every parameter the flow depends on is pinned
/// without a browser: `access_type=offline` and `prompt=consent` are what earn a
/// REFRESH token (without them Google only returns an access token, and the box
/// is signed out in an hour), and `state` is what proves the answer is ours.
pub fn authorize_url(client_id: &str, redirect_uri: &str, state: &str) -> String {
    format!(
        "{AUTHORIZE_URL}?client_id={}&redirect_uri={}&response_type=code&scope={}&access_type=offline&prompt=consent&include_granted_scopes=true&state={}",
        urlencode(client_id),
        urlencode(redirect_uri),
        urlencode(SCOPES),
        urlencode(state)
    )
}

fn random_state() -> String {
    let mut bytes = [0u8; 16];
    let random = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .is_ok();
    if !random {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.subsec_nanos() as u64)
            .unwrap_or(0);
        let mixed = nanos ^ ((now_ms() as u64) << 20) ^ std::process::id() as u64;
        bytes[..8].copy_from_slice(&mixed.to_le_bytes());
        bytes[8..].copy_from_slice(&(mixed.rotate_left(29)).to_le_bytes());
    }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

struct Pending {
    state: String,
    back: Option<String>,
    started_ms: i64,
}

static PENDING: Mutex<Vec<Pending>> = Mutex::new(Vec::new());

fn remember_pending(state: &str, back: Option<String>) {
    let now = now_ms();
    if let Ok(mut pending) = PENDING.lock() {
        pending.retain(|entry| now - entry.started_ms < WAIT.as_millis() as i64);
        pending.push(Pending { state: state.to_string(), back, started_ms: now });
    }
}

fn take_pending(state: &str) -> Option<Pending> {
    let mut pending = PENDING.lock().ok()?;
    let index = pending.iter().position(|entry| entry.state == state)?;
    let entry = pending.remove(index);
    (now_ms() - entry.started_ms < WAIT.as_millis() as i64).then_some(entry)
}

/// Where the callback page sends the browser back to: this app's own page, and
/// only a loopback one — the redirect lands on THIS host, so a page that returns
/// anywhere else was named by a device that cannot finish the flow. The value is
/// printed into an HTML attribute, so anything that could break out of one is
/// refused rather than escaped and hoped for.
pub fn return_target(raw: Option<String>) -> Option<String> {
    let raw = raw?.trim().to_string();
    let rest = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"))?;
    if raw
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>'))
    {
        return None;
    }
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let name = host.split(':').next().unwrap_or("");
    if !matches!(name, "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        return None;
    }
    Some(raw)
}

/// The code out of one request line
/// (`GET /youtube/callback?code=…&state=… HTTP/1.1`).
///
/// Every way this can go wrong is a sentence a person can act on. The `state`
/// case matters most: an answer this app did not start is refused and stores
/// NOTHING.
pub fn parse_callback(request_line: &str, expected_state: &str) -> Result<String, String> {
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
        let value = urldecode(value);
        match key {
            "code" => code = Some(value),
            "state" => state = Some(value),
            "error" => error = Some(value),
            "error_description" => description = Some(value),
            _ => {}
        }
    }
    if let Some(error) = error {
        let detail = description.unwrap_or_default();
        return Err(match error.as_str() {
            "access_denied" => {
                "the Google sign-in was cancelled in the browser, so nothing changed".to_string()
            }
            "redirect_uri_mismatch" => format!(
                "Google refused the redirect URI, so nothing changed — the OAuth client must be a Desktop app client \
                 (the loopback port is not registered anywhere){}",
                if detail.trim().is_empty() {
                    String::new()
                } else {
                    format!(": {}", detail.trim())
                }
            ),
            _ => format!(
                "Google refused the sign-in ({error}){}",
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
            "the sign-in came back with a different state than this app sent, so it was not our request and nothing \
             was stored"
                .to_string(),
        ),
        (Some(_), None) => Err("the sign-in came back without its state, so it could not be trusted".to_string()),
        _ => Err("the browser reached the app's callback but carried no code".to_string()),
    }
}

fn urldecode(value: &str) -> String {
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
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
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

fn session_file(app_data: &Path) -> PathBuf {
    app_data.join("youtube-session.json")
}

/// A search answer is KEPT, because the search is the expensive call: YouTube
/// charges 100 quota units of the 10,000 a day, so re-opening the same result
/// set must not spend a second one. Six hours is the window (a search answer
/// barely moves in an afternoon), forty questions is the cap, and the account
/// id is part of the identity so two Google logins cannot read each other's
/// rows.
const SEARCH_CACHE_TTL_MS: i64 = 6 * 60 * 60 * 1000;
const SEARCH_CACHE_MAX: usize = 40;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CachedSearch {
    /// The words as typed, so an answer can say what it asked.
    pub query: String,
    /// Normalized — the lookup key (`search_key`).
    pub key: String,
    /// The channel the answer was read with (`""` for a session with none).
    pub account: String,
    pub at_ms: i64,
    pub page: YoutubeSearchPage,
}

fn search_cache_file(app_data: &Path) -> PathBuf {
    app_data.join("youtube-searches.json")
}

/// A missing or corrupt file reads as empty, like every other record here.
pub fn read_search_cache(app_data: &Path) -> Vec<CachedSearch> {
    std::fs::read(search_cache_file(app_data))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<CachedSearch>>(&bytes).ok())
        .unwrap_or_default()
}

fn write_search_cache(app_data: &Path, entries: &[CachedSearch]) -> bool {
    let path = search_cache_file(app_data);
    let kept: Vec<&CachedSearch> = entries.iter().take(SEARCH_CACHE_MAX).collect();
    let Ok(text) = serde_json::to_vec(&kept) else {
        return false;
    };
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, text).is_err() {
        return false;
    }
    std::fs::rename(&temp, &path).is_ok()
}

/// Two spellings of one question are one charge: case and whitespace runs are
/// not a different search.
pub fn search_key(query: &str) -> String {
    query.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// The kept answer for this question on this account, with how old it is, while
/// it is still fresh. `None` is "ask YouTube".
pub fn cached_search(app_data: &Path, account: &str, query: &str) -> Option<(YoutubeSearchPage, i64)> {
    let key = search_key(query);
    if key.is_empty() {
        return None;
    }
    let now = now_ms();
    read_search_cache(app_data)
        .into_iter()
        .find(|entry| {
            entry.key == key
                && entry.account == account
                && now.saturating_sub(entry.at_ms) < SEARCH_CACHE_TTL_MS
        })
        .map(|entry| (entry.page, now.saturating_sub(entry.at_ms)))
}

fn remember_search(app_data: &Path, account: &str, page: &YoutubeSearchPage) {
    let key = search_key(&page.query);
    if key.is_empty() {
        return;
    }
    let now = now_ms();
    // The same question is REPLACED, not stacked: forty entries must be forty
    // questions, or an afternoon of refining one search evicts everything else.
    let mut entries: Vec<CachedSearch> = read_search_cache(app_data)
        .into_iter()
        .filter(|entry| {
            !(entry.key == key && entry.account == account)
                && now.saturating_sub(entry.at_ms) < SEARCH_CACHE_TTL_MS
        })
        .collect();
    entries.insert(
        0,
        CachedSearch {
            query: page.query.clone(),
            key,
            account: account.to_string(),
            at_ms: now,
            page: page.clone(),
        },
    );
    write_search_cache(app_data, &entries);
}

/// Signing out forgets the answers too — they were read on that account.
pub fn forget_searches(app_data: &Path) {
    let path = search_cache_file(app_data);
    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(path.with_extension("json.tmp"));
}

// ---------------------------------------------------------------------------
// The day's allowance — YouTube counts QUOTA, not requests
// ---------------------------------------------------------------------------

/// What each call costs. A search is 100 units of the 10,000 a day a new project
/// gets (1%), one playlist item is 50, and a read is a unit or two. The page
/// shows the count so the hundredth search of the day is not a surprise.
pub const QUOTA_LIMIT: i64 = 10_000;
pub const SEARCH_UNITS: i64 = 100;
pub const INSERT_UNITS: i64 = 50;
const READ_UNITS: i64 = 1;
/// With this many searches left the page warns before the press instead of after.
const QUOTA_WARN_SEARCHES: i64 = 10;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct QuotaDay {
    /// UTC day index (`now_ms / 86_400_000`) — a comparison, never shown.
    pub day: i64,
    pub units: i64,
    pub searches: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeQuota {
    pub units_spent: i64,
    pub units_limit: i64,
    pub units_left: i64,
    pub searches_today: i64,
    pub searches_left: i64,
    /// `QUOTA_WARN_SEARCHES` or fewer searches left today.
    pub warn: bool,
    /// The consequence, in one sentence — empty while there is room.
    pub note: String,
}

fn quota_file(app_data: &Path) -> PathBuf {
    app_data.join("youtube-quota.json")
}

fn day_index(now: i64) -> i64 {
    now.div_euclid(86_400_000)
}

/// The arithmetic, pure so both branches are pinned without waiting a day or
/// spending a search. YouTube's own counter resets at midnight PACIFIC and this
/// box has no timezone database, so the record rolls at UTC midnight and every
/// surface calls it an estimate rather than a fact.
pub fn quota_from(day: &QuotaDay, today: i64) -> YoutubeQuota {
    let spent = if day.day == today { day.units.max(0) } else { 0 };
    let searches_today = if day.day == today { day.searches.max(0) } else { 0 };
    let left = (QUOTA_LIMIT - spent).max(0);
    let searches_left = left / SEARCH_UNITS;
    let warn = searches_left <= QUOTA_WARN_SEARCHES;
    let note = if warn {
        format!(
            "About {searches_left} search(es) left, then YouTube refuses more until its counter resets at midnight \
             Pacific. This box's own count rolls at UTC midnight, so it is an estimate, not Google's number."
        )
    } else {
        String::new()
    };
    YoutubeQuota {
        units_spent: spent,
        units_limit: QUOTA_LIMIT,
        units_left: left,
        searches_today,
        searches_left,
        warn,
        note,
    }
}

/// A missing or corrupt record reads as an unspent day, and a record from an
/// earlier day reads as an unspent one too — that IS the rollover.
fn read_quota_day(app_data: &Path, now: i64) -> QuotaDay {
    let today = day_index(now);
    let stored = std::fs::read(quota_file(app_data))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<QuotaDay>(&bytes).ok())
        .unwrap_or_default();
    if stored.day == today {
        stored
    } else {
        QuotaDay { day: today, ..QuotaDay::default() }
    }
}

pub fn quota(app_data: &Path) -> YoutubeQuota {
    let now = now_ms();
    quota_from(&read_quota_day(app_data, now), day_index(now))
}

/// How many playlists a spoken answer names before it says "and N more".
pub const PLAYLISTS_IN_SENTENCE: usize = 5;

/// `3 videos` / `1 video` / `empty` — the count in words, never the bare number.
pub fn video_count_words(count: u32) -> String {
    match count {
        0 => "empty".to_string(),
        1 => "1 video".to_string(),
        n => format!("{n} videos"),
    }
}

/// What a question about the account should SAY.
///
/// The assistant speaks this, so it is prose rather than a document: who is
/// signed in, what the day has left in SEARCHES (the unit a press costs), and
/// what the playlists hold. Pure, so the spoken answer, the MCP document and any
/// page asking the same question cannot word one account three ways — and a box
/// with nobody signed in is told what to do instead of being read an empty list.
pub fn account_sentence(
    signed_in: bool,
    channel: Option<&str>,
    quota: &YoutubeQuota,
    playlists: &[YoutubePlaylist],
) -> String {
    let name = channel.map(str::trim).filter(|name| !name.is_empty());
    if !signed_in {
        return match name {
            Some(name) => format!(
                "The YouTube sign-in on this box has expired: {name} is remembered, but YouTube refuses \
                 everything until somebody signs in again on the YouTube page."
            ),
            None => "YouTube is not signed in on this box. The YouTube page takes an OAuth client and one \
                     sign-in, and after that the searches and playlists are the account's own."
                .to_string(),
        };
    }
    let who = name.unwrap_or("an unnamed channel");
    let per_day = (quota.units_limit / SEARCH_UNITS).max(1);
    let mut out = format!(
        "Signed in to YouTube as {who}. {} of {per_day} searches are left today.",
        quota.searches_left.max(0)
    );
    if playlists.is_empty() {
        out.push_str(" The account has no playlists yet.");
        return out;
    }
    let shown: Vec<String> = playlists
        .iter()
        .take(PLAYLISTS_IN_SENTENCE)
        .map(|list| format!("{} ({})", list.title.trim(), video_count_words(list.item_count)))
        .collect();
    let more = playlists.len().saturating_sub(shown.len());
    out.push_str(&format!(
        " {} playlist(s): {}{}.",
        playlists.len(),
        shown.join(", "),
        if more > 0 { format!(" and {more} more") } else { String::new() }
    ));
    out
}

/// Charge the day and write it through. A failed write loses the COUNT, never
/// the call: the answer from YouTube is what the person asked for.
pub fn note_units(app_data: &Path, units: i64, searches: i64) {
    let now = now_ms();
    let mut day = read_quota_day(app_data, now);
    day.units = day.units.saturating_add(units.max(0));
    day.searches = day.searches.saturating_add(searches.max(0));
    let Ok(text) = serde_json::to_vec(&day) else {
        return;
    };
    let path = quota_file(app_data);
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, text).is_ok() {
        let _ = std::fs::rename(&temp, &path);
    }
}

// ---------------------------------------------------------------------------
// "Add to playlist": which playlist, BEFORE anything is written
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeAddPlan {
    pub video_id: String,
    /// The playlist the press WOULD write to.
    pub playlist: Option<YoutubePlaylist>,
    /// More than one playlist shares the name — the choice is the person's.
    pub candidates: Vec<YoutubePlaylist>,
    pub note: Option<String>,
}

/// An ID wins outright, then an exact name, then a name contained in exactly one
/// title. Two candidates is a QUESTION: which of a person's playlists to write to
/// is theirs to say, and guessing would put a video in the wrong list with no
/// undo on this side.
#[derive(Debug, Clone)]
pub enum PlaylistPick {
    One(YoutubePlaylist),
    Many(Vec<YoutubePlaylist>),
    None,
}

impl PlaylistPick {
    fn into_one(self) -> PlaylistPick {
        match self {
            PlaylistPick::Many(mut found) => match found.pop() {
                Some(playlist) => PlaylistPick::One(playlist),
                None => PlaylistPick::None,
            },
            other => other,
        }
    }
}

/// The ONE resolver, shared by the page's dry run and the MCP tool, so a preview
/// and the write it previews cannot name different playlists.
pub fn resolve_playlist(lists: &[YoutubePlaylist], wanted: &str) -> PlaylistPick {
    let wanted = wanted.trim();
    if let Some(playlist) = lists.iter().find(|list| list.id == wanted) {
        return PlaylistPick::One(playlist.clone());
    }
    let name = wanted.to_lowercase();
    if name.is_empty() {
        return PlaylistPick::None;
    }
    // An exact name is the strongest match — but TWO playlists can carry the
    // same one (YouTube allows it, and a person who renamed one to match the
    // other means it). Taking the first would put a video in a list nobody
    // chose, which is why a duplicate is a question and not a pick.
    let exact: Vec<YoutubePlaylist> = lists
        .iter()
        .filter(|list| list.title.trim().to_lowercase() == name)
        .cloned()
        .collect();
    match exact.len() {
        0 => {}
        1 => return PlaylistPick::Many(exact).into_one(),
        _ => return PlaylistPick::Many(exact),
    }
    let loose: Vec<YoutubePlaylist> = lists
        .iter()
        .filter(|list| list.title.to_lowercase().contains(&name))
        .cloned()
        .collect();
    match loose.len() {
        0 => PlaylistPick::None,
        1 => PlaylistPick::Many(loose).into_one(),
        _ => PlaylistPick::Many(loose),
    }
}

/// The plan as data, so the shapes are pinned without a network.
pub fn add_plan_from(
    pick: PlaylistPick,
    video_id: &str,
    wanted: &str,
    lists: &[YoutubePlaylist],
) -> YoutubeAddPlan {
    let base = YoutubeAddPlan { video_id: video_id.to_string(), ..YoutubeAddPlan::default() };
    match pick {
        PlaylistPick::One(playlist) => YoutubeAddPlan { playlist: Some(playlist), ..base },
        PlaylistPick::Many(candidates) => YoutubeAddPlan {
            note: Some(format!(
                "more than one playlist matches “{wanted}” — which one should the video go into?"
            )),
            candidates,
            ..base
        },
        PlaylistPick::None => {
            let names: Vec<&str> = lists.iter().map(|list| list.title.as_str()).collect();
            let note = if names.is_empty() {
                "this channel has no playlists yet — make one before adding a video".to_string()
            } else {
                format!("no playlist called “{wanted}”. This account has: {}", names.join(", "))
            };
            YoutubeAddPlan { note: Some(note), ..base }
        }
    }
}

/// Resolve the playlist a press would write to, WITHOUT writing: one
/// `playlists.list` unit, and `youtube_playlist_add` takes the id this answers
/// with. A dropdown that went stale (a playlist renamed or deleted since the
/// page loaded) is caught here, before the item is written.
pub async fn playlist_plan(
    store: &Store,
    app_data: &Path,
    video_id: &str,
    wanted: &str,
) -> Result<YoutubeAddPlan, String> {
    let video_id = video_id.trim();
    if video_id.is_empty() {
        return Err("That row carries no video id, so it cannot be added.".to_string());
    }
    let wanted = wanted.trim();
    if wanted.is_empty() {
        return Err("Choose a playlist first — an item belongs to one.".to_string());
    }
    let lists = playlists(store, app_data).await?;
    Ok(add_plan_from(resolve_playlist(&lists, wanted), video_id, wanted, &lists))
}

#[cfg(test)]
mod quota_and_plan_tests {
    use super::*;

    fn list(id: &str, title: &str, items: u32) -> YoutubePlaylist {
        YoutubePlaylist {
            id: id.into(),
            title: title.into(),
            item_count: items,
            privacy: Some("private".into()),
            thumbnail_url: None,
        }
    }

    #[test]
    fn a_new_day_starts_the_allowance_over() {
        let today = 20_000;
        let spent = QuotaDay { day: today, units: 400, searches: 4 };
        let now = quota_from(&spent, today);
        assert_eq!(now.units_spent, 400);
        assert_eq!(now.searches_today, 4);
        assert_eq!(now.searches_left, 96);
        assert!(!now.warn);
        // Yesterday's spend is not today's: the record's day is the rollover.
        let tomorrow = quota_from(&spent, today + 1);
        assert_eq!(tomorrow.units_spent, 0);
        assert_eq!(tomorrow.searches_left, 100);
        assert_eq!(tomorrow.searches_today, 0);
    }

    #[test]
    fn a_blank_record_reads_as_a_full_allowance() {
        let quota = quota_from(&QuotaDay::default(), 0);
        assert_eq!(quota.units_spent, 0);
        assert_eq!(quota.searches_left, QUOTA_LIMIT / SEARCH_UNITS);
        assert!(!quota.warn);
        assert!(quota.note.is_empty());
    }

    #[test]
    fn a_nearly_spent_allowance_warns_with_the_searches_left() {
        let today = 7;
        let quota = quota_from(&QuotaDay { day: today, units: 9_500, searches: 95 }, today);
        assert_eq!(quota.searches_left, 5);
        assert!(quota.warn);
        assert!(quota.note.contains("5 search"), "{}", quota.note);
        assert!(quota.note.contains("estimate"));
        // A spent-out day is the same answer with nothing left, never a panic.
        let gone = quota_from(&QuotaDay { day: today, units: 10_400, searches: 104 }, today);
        assert_eq!(gone.units_left, 0);
        assert_eq!(gone.searches_left, 0);
        assert!(gone.warn);
    }

    #[test]
    fn the_plan_names_the_playlist_the_press_would_write_to() {
        let lists = vec![list("PL1", "Road trips", 3), list("PL2", "Road trips 2026", 0)];
        let plan = add_plan_from(resolve_playlist(&lists, "PL1"), "vid", "PL1", &lists);
        assert_eq!(plan.playlist.map(|playlist| playlist.id), Some("PL1".to_string()));
        assert!(plan.candidates.is_empty());
        assert!(plan.note.is_none());
    }

    #[test]
    fn two_playlists_of_one_name_are_a_question_the_plan_asks() {
        let lists = vec![list("PL1", "Road trips", 3), list("PL2", "Road trips", 0)];
        let plan = add_plan_from(resolve_playlist(&lists, "road trips"), "vid", "road trips", &lists);
        assert!(plan.playlist.is_none());
        assert_eq!(plan.candidates.len(), 2);
        assert!(plan.note.unwrap().contains("which one"));
    }

    #[test]
    fn a_name_nothing_carries_says_what_the_account_does_have() {
        let lists = vec![list("PL1", "Road trips", 3)];
        let plan = add_plan_from(resolve_playlist(&lists, "jazz"), "vid", "jazz", &lists);
        assert!(plan.playlist.is_none());
        let note = plan.note.unwrap();
        assert!(note.contains("jazz"), "{note}");
        assert!(note.contains("Road trips"));
    }
}

/// A session is a CHANNEL plus a credential. A file with neither is not a
/// session, which is what makes an emptied file read as signed out.
pub fn read_session(app_data: &Path) -> Option<YoutubeSession> {
    let bytes = std::fs::read(session_file(app_data)).ok()?;
    let session: YoutubeSession = serde_json::from_slice(&bytes).ok()?;
    if session.channel.id.trim().is_empty() {
        return None;
    }
    Some(session)
}

/// Owner-only (0600), because it holds a refresh token that can mint access
/// tokens for months.
fn write_session(app_data: &Path, session: &YoutubeSession) -> Result<(), String> {
    let path = session_file(app_data);
    let temp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(session).map_err(|e| e.to_string())?;
    std::fs::write(&temp, bytes).map_err(|e| format!("the YouTube session could not be written: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temp, &path).map_err(|e| format!("the YouTube session could not be stored: {e}"))?;
    Ok(())
}

pub fn clear_session(app_data: &Path) -> Result<bool, String> {
    let path = session_file(app_data);
    let existed = path.exists();
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(existed),
        Err(error) => Err(format!("the YouTube session could not be cleared: {error}")),
    }
}

pub fn status(store: &Store, app_data: &Path) -> YoutubeStatus {
    status_with(configured(store), keyed(store), app_data)
}

fn status_with(configured: bool, keyed: bool, app_data: &Path) -> YoutubeStatus {
    let session = read_session(app_data);
    let now = now_ms();
    let has_token = session
        .as_ref()
        .is_some_and(|session| !session.access_token.trim().is_empty());
    // A refresh token is a live credential even when the ACCESS token has run
    // out — `access_token()` renews it silently, so that is NOT an expired
    // session. Only a session with nothing left to renew with is expired.
    let has_refresh = session
        .as_ref()
        .and_then(|session| session.refresh_token.as_ref())
        .is_some_and(|token| !token.trim().is_empty());
    let access_dead = session
        .as_ref()
        .and_then(|session| session.expires_at_ms)
        .is_some_and(|expires| expires <= now);
    let expired = session.is_some() && !has_refresh && (!has_token || access_dead);
    let signed_in = session.is_some() && (has_refresh || (has_token && !access_dead));
    let note = if session.is_some() && expired {
        Some(
            "the YouTube sign-in has expired and there is no refresh token left — signing in again is one press, and \
             the channel name is kept until then"
                .to_string(),
        )
    } else {
        None
    };
    YoutubeStatus {
        configured,
        keyed,
        searchable: keyed || signed_in,
        signed_in,
        channel: session.as_ref().map(|session| session.channel.clone()),
        expires_at_ms: session.as_ref().and_then(|session| session.expires_at_ms),
        expired,
        scopes: session.as_ref().map(|session| session.scopes.clone()).unwrap_or_default(),
        redirect_uri: callback_uri(),
        scope_note: SCOPE_NOTE.to_string(),
        quota_note: QUOTA_NOTE.to_string(),
        quota: quota(app_data),
        note,
    }
}

/// What a token response (`{"access_token":…,"expires_in":…,"refresh_token":…}`)
/// says, turned into the session fields it owns. Pure, so the `expires_in` ->
/// absolute stamp conversion is pinned: a token kept with a RELATIVE lifetime
/// would look valid for ever.
pub fn token_fields(body: &serde_json::Value, now: i64) -> Result<(String, Option<String>, Option<i64>, Vec<String>), String> {
    let access = body
        .get("access_token")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "Google answered the code exchange without an access token".to_string())?;
    let refresh = body
        .get("refresh_token")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string);
    let expires_at_ms = body
        .get("expires_in")
        .and_then(|value| value.as_i64())
        .filter(|seconds| *seconds > 0)
        .map(|seconds| now + seconds * 1000);
    let scopes = body
        .get("scope")
        .and_then(|value| value.as_str())
        .map(|value| {
            value
                .split_whitespace()
                .filter(|scope| !scope.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok((access.to_string(), refresh, expires_at_ms, scopes))
}

/// One request against the Data API, with Google's own message quoted when it
/// refuses. `quotaExceeded` gets the one sentence that tells a person what to do
/// (wait, or search less), because the generic body is a wall of JSON and the
/// reason is three levels down.
async fn api_call(
    method: reqwest::Method,
    url: String,
    token: &str,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let client = reqwest::Client::new();
    let request = client
        .request(method, &url)
        .header("Accept", "application/json")
        .bearer_auth(token)
        .timeout(TIMEOUT);
    let request = match body {
        Some(payload) => request
            .header("Content-Type", "application/json")
            .body(payload.to_string()),
        None => request,
    };
    fetch_json(request).await
}

/// The half a call shares with the KEY path: send it, and turn Google's own
/// refusal into the sentence a person can act on. Split out because an
/// anonymous search carries `key=` in the query instead of a bearer token.
async fn fetch_json(request: reqwest::RequestBuilder) -> Result<serde_json::Value, String> {
    let response = request
        .send()
        .await
        .map_err(|error| format!("YouTube did not answer: {error}"))?;;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let payload: serde_json::Value =
        serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if status.is_success() {
        return Ok(payload);
    }
    let error = payload.get("error").unwrap_or(&serde_json::Value::Null);
    let reason = error
        .get("errors")
        .and_then(|errors| errors.as_array())
        .and_then(|errors| errors.first())
        .and_then(|first| first.get("reason"))
        .and_then(|reason| reason.as_str())
        .unwrap_or("");
    let message = error
        .get("message")
        .and_then(|message| message.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    Err(api_error(status.as_u16(), reason, &message))
}

/// Google's refusal as a sentence. Pure, so each reason is pinned without a
/// network: these four are the ones a person actually meets.
pub fn api_error(status: u16, reason: &str, message: &str) -> String {
    let detail = if message.is_empty() {
        String::new()
    } else {
        format!(": {message}")
    };
    match reason {
        "quotaExceeded" | "dailyLimitExceeded" => format!(
            "YouTube's daily quota is spent (the search API costs 100 units of 10,000) — it resets at midnight \
             Pacific{detail}"
        ),
        "rateLimitExceeded" | "userRateLimitExceeded" => {
            format!("YouTube is rate-limiting this box right now — try again in a minute{detail}")
        }
        "youtubeSignupRequired" => {
            "that Google account has no YouTube channel, so there is no playlist to add to — create one at \
             youtube.com first"
                .to_string()
        }
        "insufficientPermissions" | "forbidden" => format!(
            "YouTube refused this for the signed-in account — the sign-in may predate the youtube scope, so signing \
             in again renews it{detail}"
        ),
        "accessNotConfigured" => format!(
            "the YouTube Data API v3 is not enabled for this OAuth client's project (Google Cloud console → APIs & \
             Services → Enable APIs){detail}"
        ),
        _ if status == 401 => format!(
            "the YouTube token is no longer accepted — signing in again renews it{detail}"
        ),
        _ => format!("YouTube answered {status}{detail}"),
    }
}

fn text_at<'a>(value: &'a serde_json::Value, path: &[&str]) -> Option<&'a str> {
    let mut current = Some(value);
    for key in path {
        current = current.and_then(|cursor| cursor.get(*key));
    }
    current.and_then(|value| value.as_str()).map(str::trim).filter(|text| !text.is_empty())
}

fn thumbnail(snippet: &serde_json::Value) -> Option<String> {
    for size in ["medium", "high", "standard", "default"] {
        if let Some(url) = text_at(snippet, &["thumbnails", size, "url"]) {
            return Some(url.to_string());
        }
    }
    None
}

/// The search request, with YouTube's own embedding filter on it.
///
/// `videoEmbeddable=true` restricts an answer to videos that may be played in
/// a page that is not youtube.com — which is every result here, because the app
/// frames YouTube's own embed player. Without it a search happily lists videos
/// whose owner has blocked third-party sites, and the press that follows shows
/// the player's "Video unavailable — playback on other websites has been
/// disabled by the video owner" (error 150), which reads as a broken app rather
/// than as the rights holder's decision.
pub fn search_url(query: &str, max: u32) -> String {
    format!(
        "{API}/search?part=snippet&type=video&videoEmbeddable=true&maxResults={max}&q={}",
        urlencode(query)
    )
}

/// `search.list` as the page draws it. An item with no `id.videoId` is a channel
/// or a playlist that answered a `type=video` search anyway — dropped rather
/// than rendered as a video that cannot play.
pub fn parse_search(body: &serde_json::Value) -> Vec<YoutubeVideo> {
    body.get("items")
        .and_then(|items| items.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let video_id = text_at(item, &["id", "videoId"])?.to_string();
                    let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
                    Some(YoutubeVideo {
                        video_id,
                        title: text_at(snippet, &["title"]).unwrap_or("Untitled").to_string(),
                        channel: text_at(snippet, &["channelTitle"]).unwrap_or_default().to_string(),
                        channel_id: text_at(snippet, &["channelId"]).unwrap_or_default().to_string(),
                        description: text_at(snippet, &["description"]).unwrap_or_default().to_string(),
                        published_at: text_at(snippet, &["publishedAt"]).map(str::to_string),
                        thumbnail_url: thumbnail(snippet),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `playlists.list?mine=true`.
pub fn parse_playlists(body: &serde_json::Value) -> Vec<YoutubePlaylist> {
    body.get("items")
        .and_then(|items| items.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = text_at(item, &["id"])?.to_string();
                    let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
                    let item_count = item
                        .get("contentDetails")
                        .and_then(|details| details.get("itemCount"))
                        .and_then(|count| count.as_u64())
                        .unwrap_or(0) as u32;
                    Some(YoutubePlaylist {
                        id,
                        title: text_at(snippet, &["title"]).unwrap_or("Untitled playlist").to_string(),
                        item_count,
                        privacy: text_at(item, &["status", "privacyStatus"]).map(str::to_string),
                        thumbnail_url: thumbnail(snippet),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `channels.list?mine=true&part=snippet` — who the token belongs to.
pub fn parse_channel(body: &serde_json::Value) -> Option<YoutubeChannel> {
    let item = body.get("items")?.as_array()?.first()?;
    let id = text_at(item, &["id"])?.to_string();
    let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
    Some(YoutubeChannel {
        id,
        title: text_at(snippet, &["title"]).unwrap_or("Your channel").to_string(),
        thumbnail_url: thumbnail(snippet),
    })
}

/// A live access token: the stored one while it has time left, otherwise a
/// silent refresh. Only a session with nothing to renew with is an error, and
/// that error is the sentence the page shows.
pub(crate) async fn access_token(store: &Store, app_data: &Path) -> Result<String, String> {
    let session = read_session(app_data)
        .ok_or_else(|| {
            "nobody is signed in to YouTube on this machine — a playlist lives on a Google account, so that needs \
             Sign in with Google (a search works without one)"
                .to_string()
        })?;
    let now = now_ms();
    let fresh = !session.access_token.trim().is_empty()
        && session.expires_at_ms.map_or(false, |expires| expires > now + TOKEN_MARGIN_MS);
    if fresh {
        return Ok(session.access_token);
    }
    let Some(refresh) = session
        .refresh_token
        .as_ref()
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
    else {
        return Err(
            "the YouTube token has run out and there is no refresh token — sign in again, which is one press"
                .to_string(),
        );
    };
    let (client_id, secret) = credentials(store).ok_or_else(|| NO_APP.to_string())?;
    let response = reqwest::Client::new()
        .post(TOKEN_URL)
        .header("Accept", "application/json")
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", secret.as_str()),
            ("refresh_token", refresh.as_str()),
            ("grant_type", "refresh_token"),
        ])
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("Google did not answer the token renewal: {error}"))?;
    let status = response.status().as_u16();
    // `reqwest` here has no `json` feature (the same reason car_shopper sends its
    // body by hand): the document is parsed from the text.
    let text = response.text().await.unwrap_or_default();
    let body: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !(200..300).contains(&status) {
        let reason = text_at(&body, &["error"]).unwrap_or("invalid_grant");
        let detail = text_at(&body, &["error_description"]).unwrap_or("");
        // A revoked or expired refresh token is a dead credential: drop it and
        // keep the channel name, exactly like Facebook's sweep.
        if matches!(reason, "invalid_grant" | "invalid_client" | "unauthorized_client") {
            let identity = YoutubeSession { access_token: String::new(), refresh_token: None, ..session };
            let _ = write_session(app_data, &identity);
            return Err(format!(
                "Google no longer accepts this sign-in ({reason}{}) — press Sign in again",
                if detail.is_empty() { String::new() } else { format!(": {detail}") }
            ));
        }
        return Err(format!("Google refused the token renewal ({reason}){}{detail}", if detail.is_empty() { "" } else { ": " }));
    }
    let (access, renewed, expires, scopes) = token_fields(&body, now)?;
    let updated = YoutubeSession {
        access_token: access.clone(),
        refresh_token: renewed.or(Some(refresh)),
        expires_at_ms: expires,
        scopes: if scopes.is_empty() { session.scopes.clone() } else { scopes },
        channel: session.channel.clone(),
        signed_in_ms: session.signed_in_ms,
    };
    write_session(app_data, &updated)?;
    Ok(access)
}

/// Which credential a search uses.
///
/// An account is the better answer where there is one — its own private videos
/// answer too — and the anonymous key is what makes the page usable with no
/// Google login at all. Neither is a SENTENCE rather than a silent empty page.
fn anonymous_key(store: &Store, signed_in: bool) -> Result<Option<String>, String> {
    if signed_in {
        return Ok(None);
    }
    if let Some(key) = api_key(store) {
        return Ok(Some(key));
    }
    Err(
        "nothing to search with yet — add a YouTube API key on this page (search, no account needed) or sign \
         in with Google (search and playlists)"
            .to_string(),
    )
}

/// Search the signed-in account can see (its own private videos included, which
/// is why an ACCOUNT uses the person's token rather than an API key). With no
/// account the key answers public results, which is the whole anonymous mode.
pub async fn search(
    store: &Store,
    app_data: &Path,
    query: &str,
    max: Option<u32>,
    refresh: bool,
) -> Result<YoutubeSearchPage, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("Type something to search for — an empty search asks YouTube for nothing.".to_string());
    }
    let account = read_session(app_data)
        .map(|session| session.channel.id)
        .unwrap_or_default();
    // A repeat of the same question is answered from the KEPT copy: a search
    // costs 100 quota units (1% of the day), and re-opening a result set must
    // not spend a second one. `refresh` is the page's own "ask YouTube again".
    if !refresh {
        if let Some((mut page, age)) = cached_search(app_data, &account, query) {
            let kept = if age < 90_000 {
                "kept from a moment ago — no quota spent".to_string()
            } else {
                format!(
                    "kept from {} min ago — no quota spent (asking YouTube again costs 100 units)",
                    age / 60_000
                )
            };
            page.note = Some(match page.note.take() {
                Some(existing) => format!("{existing} · {kept}"),
                None => kept,
            });
            // A kept answer is still a search the person made, so the local
            // history learns it without spending anything.
            let _ = record_search(app_data, query);
            return Ok(page);
        }
    }
    let max = max.unwrap_or(DEFAULT_RESULTS).clamp(1, MAX_RESULTS);
    let url = search_url(query, max);
    let signed_in = read_session(app_data).is_some();
    let body = match anonymous_key(store, signed_in)? {
        Some(key) => {
            let request = reqwest::Client::new()
                .get(format!("{url}&key={}", urlencode(&key)))
                .header("Accept", "application/json")
                .timeout(TIMEOUT);
            fetch_json(request).await.map_err(|error| {
                // The key is not an account, so a refusal must not send
                // somebody to a sign-in that is not the problem.
                if error.contains("not enabled") || error.to_lowercase().contains("api key") {
                    format!(
                        "{error} (this is the anonymous API key — check YouTube Data API v3 is enabled for \
                         the key's project, and that the key allows the YouTube Data API)"
                    )
                } else {
                    error
                }
            })?
        }
        None => api_call(reqwest::Method::GET, url, &access_token(store, app_data).await?, None).await?,
    };
    // Charged only on a SUCCESSFUL call: a refusal spent nothing.
    note_units(app_data, SEARCH_UNITS, 1);
    let _ = record_search(app_data, query);
    let videos = parse_search(&body);
    let total = body
        .get("pageInfo")
        .and_then(|info| info.get("totalResults"))
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    let note = if videos.is_empty() {
        Some(format!("YouTube answered no videos for “{query}”."))
    } else {
        None
    };
    let page = YoutubeSearchPage { query: query.to_string(), videos, total, note };
    remember_search(app_data, &account, &page);
    Ok(page)
}

pub async fn playlists(store: &Store, app_data: &Path) -> Result<Vec<YoutubePlaylist>, String> {
    let token = access_token(store, app_data).await?;
    let url = format!("{API}/playlists?part=snippet,contentDetails,status&mine=true&maxResults=50");
    let body = api_call(reqwest::Method::GET, url, &token, None).await?;
    note_units(app_data, READ_UNITS, 0);
    Ok(parse_playlists(&body))
}

/// Create a playlist on the signed-in channel. `privacy` is YouTube's own
/// vocabulary; anything else is refused rather than guessed at, because a
/// mistyped privacy silently publishes something.
pub async fn playlist_create(
    store: &Store,
    app_data: &Path,
    title: &str,
    privacy: Option<&str>,
) -> Result<YoutubePlaylist, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("A playlist needs a name.".to_string());
    }
    if title.chars().count() > 150 {
        return Err("YouTube takes at most 150 characters for a playlist name.".to_string());
    }
    let privacy = privacy_arg(privacy)?;
    let token = access_token(store, app_data).await?;
    let body = serde_json::json!({
        "snippet": { "title": title },
        "status": { "privacyStatus": privacy },
    });
    let payload = api_call(
        reqwest::Method::POST,
        format!("{API}/playlists?part=snippet,status"),
        &token,
        Some(body),
    )
    .await?;
    note_units(app_data, READ_UNITS, 0);
    let created = parse_playlists(&serde_json::json!({ "items": [payload.clone()] }));
    if let Some(playlist) = created.into_iter().next() {
        return Ok(playlist);
    }
    // A create answers the playlist document WITHOUT `contentDetails`, so a
    // parser that insists on a full list item would call a success a failure.
    let id = text_at(&payload, &["id"])
        .ok_or_else(|| "YouTube answered the new playlist without an id".to_string())?
        .to_string();
    Ok(YoutubePlaylist {
        id,
        title: text_at(&payload, &["snippet", "title"]).unwrap_or(title).to_string(),
        item_count: 0,
        privacy: Some(privacy.to_string()),
        thumbnail_url: thumbnail(payload.get("snippet").unwrap_or(&serde_json::Value::Null)),
    })
}

/// `private` / `public` / `unlisted`, defaulting to `private` — a playlist a
/// person asked for is theirs until they say otherwise.
pub fn privacy_arg(raw: Option<&str>) -> Result<&'static str, String> {
    let value = raw.unwrap_or("").trim().to_ascii_lowercase();
    match value.as_str() {
        "" | "private" => Ok("private"),
        "public" => Ok("public"),
        "unlisted" => Ok("unlisted"),
        other => Err(format!(
            "A YouTube playlist is private, unlisted or public — not “{other}”."
        )),
    }
}

/// Add one video to one playlist. Answers the sentence the page shows.
pub async fn playlist_add(
    store: &Store,
    app_data: &Path,
    playlist_id: &str,
    video_id: &str,
) -> Result<String, String> {
    let playlist_id = playlist_id.trim();
    let video_id = video_id.trim();
    if playlist_id.is_empty() {
        return Err("Choose a playlist first — an item belongs to one.".to_string());
    }
    if video_id.is_empty() {
        return Err("That row carries no video id, so it cannot be added.".to_string());
    }
    let token = access_token(store, app_data).await?;
    let body = serde_json::json!({
        "snippet": {
            "playlistId": playlist_id,
            "resourceId": { "kind": "youtube#video", "videoId": video_id },
        }
    });
    let payload = api_call(
        reqwest::Method::POST,
        format!("{API}/playlistItems?part=snippet"),
        &token,
        Some(body),
    )
    .await?;
    note_units(app_data, INSERT_UNITS, 0);
    let title = text_at(&payload, &["snippet", "title"]).unwrap_or("the video").to_string();
    Ok(format!("Added “{title}” to the playlist."))
}

/// Code -> tokens -> who it belongs to, then store.
async fn exchange(
    store: &Store,
    app_data: &Path,
    client_id: &str,
    secret: &str,
    redirect_uri: &str,
    code: &str,
) -> Result<YoutubeSession, String> {
    let response = reqwest::Client::new()
        .post(TOKEN_URL)
        .header("Accept", "application/json")
        .form(&[
            ("code", code),
            ("client_id", client_id),
            ("client_secret", secret),
            ("redirect_uri", redirect_uri),
            ("grant_type", "authorization_code"),
        ])
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("Google did not answer the code exchange: {error}"))?;
    let status = response.status().as_u16();
    // `reqwest` here has no `json` feature (the same reason car_shopper sends its
    // body by hand): the document is parsed from the text.
    let text = response.text().await.unwrap_or_default();
    let body: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !(200..300).contains(&status) {
        let reason = text_at(&body, &["error"]).unwrap_or("unknown_error");
        let detail = text_at(&body, &["error_description"]).unwrap_or("");
        return Err(match reason {
            "invalid_client" => format!(
                "Google refused the client id and secret — check both on the YouTube page{}",
                if detail.is_empty() { String::new() } else { format!(" (it said: {detail})") }
            ),
            "redirect_uri_mismatch" => format!(
                "Google refused the redirect URI {redirect_uri} — the OAuth client has to be a Desktop app client{}",
                if detail.is_empty() { String::new() } else { format!(" (it said: {detail})") }
            ),
            "invalid_grant" => format!(
                "that authorization code was already used or has expired (they last minutes) — press Sign in again{}",
                if detail.is_empty() { String::new() } else { format!(" (it said: {detail})") }
            ),
            other => format!(
                "Google refused the sign-in ({other}){}",
                if detail.is_empty() { String::new() } else { format!(": {detail}") }
            ),
        });
    }
    let now = now_ms();
    let (access, refresh, expires, scopes) = token_fields(&body, now)?;
    let channel = api_call(
        reqwest::Method::GET,
        format!("{API}/channels?part=snippet&mine=true"),
        &access,
        None,
    )
    .await
    .and_then(|body| {
        parse_channel(&body)
            .ok_or_else(|| "this Google account has no YouTube channel to show".to_string())
    })?;
    let session = YoutubeSession {
        access_token: access,
        refresh_token: refresh,
        expires_at_ms: expires,
        scopes,
        channel,
        signed_in_ms: now,
    };
    write_session(app_data, &session)?;
    Ok(session)
}

fn listener() -> Result<TcpListener, String> {
    let listener = TcpListener::bind(("127.0.0.1", port())).map_err(|error| {
        format!(
            "the sign-in listener could not open port {}{} — another sign-in may already be waiting",
            port(),
            if error.kind() == std::io::ErrorKind::AddrInUse {
                " (it is in use)"
            } else {
                ""
            }
        )
    })?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("the sign-in listener could not be prepared: {error}"))?;
    Ok(listener)
}

/// A request that was not OUR answer — a different `state`, or none at all —
/// must not end the flow. The real answer may still be on its way, and the
/// callback port is a fixed one anything on this host can reach.
fn is_not_ours(outcome: &Result<String, String>) -> bool {
    match outcome {
        Ok(_) => false,
        Err(error) => error.contains("different state") || error.contains("without its state"),
    }
}

fn wait_for_request(
    listener: TcpListener,
    expected_state: &str,
) -> Result<(TcpStream, Result<String, String>), String> {
    use std::io::Write as _;
    let deadline = Instant::now() + WAIT;
    loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(TIMEOUT));
                let mut buffer = [0u8; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let line = request.lines().next().unwrap_or("").to_string();
                let outcome = parse_callback(&line, expected_state);
                if is_not_ours(&outcome) {
                    // Answer IT and keep listening. Bench 2026-11-17: one foreign
                    // callback on the port ended the flow, and the browser's real
                    // answer then got "Connection refused" — a refused stranger
                    // costing a genuine sign-in.
                    let page = page_html(&outcome, None);
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
                        page.len()
                    );
                    let _ = stream.flush();
                    continue;
                }
                return Ok((stream, outcome));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(format!(
                        "the sign-in was not finished within {} seconds — the app stopped listening, and nothing changed",
                        WAIT.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                return Err(format!("the sign-in listener could not accept a connection: {error}"))
            }
        }
    }
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn page_html(outcome: &Result<String, String>, back: Option<&str>) -> String {
    let body = match (outcome, back) {
        (Ok(sentence), Some(back)) => format!(
            "<p>{sentence}</p><meta http-equiv=\"refresh\" content=\"2;url={back}\">\
             <p><a href=\"{back}\">Back to TheDorey</a></p>",
            sentence = html_escape(sentence),
            back = html_escape(back)
        ),
        (Ok(sentence), None) => format!(
            "<p>{}</p><p>You can close this window and go back to TheDorey.</p>",
            html_escape(sentence)
        ),
        (Err(error), Some(back)) => format!(
            "<p>{}</p><p><a href=\"{back}\">Back to TheDorey</a></p>",
            html_escape(error),
            back = html_escape(back)
        ),
        (Err(error), None) => format!("<p>{}</p>", html_escape(error)),
    };
    format!(
        "<!doctype html><meta charset=\"utf-8\"><title>TheDorey · YouTube</title>\
         <style>body{{font:16px/1.5 system-ui,sans-serif;margin:3rem;max-width:34rem}}</style>\
         {body}"
    )
}

fn answer(stream: &mut TcpStream, outcome: &Result<String, String>, back: Option<&str>) {
    let page = page_html(outcome, back);
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        page.len(),
        page
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// One whole flow, blocking: wait for the redirect, exchange, store, and only
/// THEN answer the browser. Replying first would send a person back to a page
/// that says nobody is signed in.
fn run_flow(
    listener: TcpListener,
    store: Arc<Store>,
    app_data: PathBuf,
    client_id: String,
    secret: String,
    redirect_uri: String,
    state: String,
    back: Option<String>,
) {
    let outcome = match wait_for_request(listener, &state) {
        Ok((mut stream, parsed)) => {
            let result = match parsed {
                Ok(code) => tauri::async_runtime::block_on(exchange(
                    &store,
                    &app_data,
                    &client_id,
                    &secret,
                    &redirect_uri,
                    &code,
                ))
                .map(|session| {
                    println!("[youtube] signed in as {} ({})", session.channel.title, session.channel.id);
                    format!("Signed in as {}.", session.channel.title)
                }),
                Err(error) => Err(error),
            };
            answer(&mut stream, &result, back.as_deref());
            result
        }
        Err(error) => Err(error),
    };
    match outcome {
        Ok(sentence) => println!("[youtube] {sentence}"),
        Err(error) => println!("[youtube] the sign-in failed: {error}"),
    }
}

/// Start a flow and return the consent URL AT ONCE, with the listener already
/// bound. That is what lets a page which IS the screen (a browser kiosk) put
/// Google's consent page in the window a person is looking at: the callback
/// page then returns them to `back`.
pub fn begin(store: Arc<Store>, app_data: &Path, back: Option<String>) -> Result<YoutubeBegin, String> {
    let (client_id, secret) = credentials(&store).ok_or_else(|| NO_APP.to_string())?;
    let listener = listener()?;
    let redirect_uri = callback_uri();
    let state = random_state();
    let authorize_url = authorize_url(&client_id, &redirect_uri, &state);
    let back = return_target(back);
    remember_pending(&state, back.clone());
    let (owned_store, owned_data) = (store, app_data.to_path_buf());
    // The thread owns its copy: the same URI is what the answer carries back to
    // the page, so it cannot be moved out from under it.
    let flow_redirect = redirect_uri.clone();
    std::thread::spawn(move || {
        run_flow(listener, owned_store, owned_data, client_id, secret, flow_redirect, state, back)
    });
    Ok(YoutubeBegin { authorize_url, redirect_uri })
}

pub fn sign_out(app_data: &Path) -> Result<bool, String> {
    // The kept searches were read on the account being left, so they go with it.
    forget_searches(app_data);
    let cleared = clear_session(app_data)?;
    if cleared {
        println!("[youtube] signed out");
    }
    Ok(cleared)
}

/// Save (or clear) the OAuth client. An empty pair clears BOTH, so a
/// half-configured app can never look ready.
pub fn set_client(
    store: &Store,
    client_id: Option<String>,
    secret: Option<String>,
) -> Result<bool, String> {
    let id = clean(client_id);
    let secret = clean(secret);
    match (id, secret) {
        (Some(id), Some(secret)) => {
            store.pref_set(CLIENT_ID_PREF, &id)?;
            store.pref_set(CLIENT_SECRET_PREF, &secret)?;
            Ok(true)
        }
        _ => {
            store.pref_set(CLIENT_ID_PREF, "")?;
            store.pref_set(CLIENT_SECRET_PREF, "")?;
            Ok(false)
        }
    }
}

/// What this box remembers about YouTube, kept LOCALLY on purpose: the page
/// works with no Google account, so there is no account to hang a history on,
/// and what somebody searched for and played is theirs to keep on their own
/// machine. Recent searches and what was played ARE the history; `saved` is the
/// small deliberate list a person keeps. One file, newest first, and a missing
/// or corrupt one reads as empty rather than as an error.
pub const HISTORY_FILE: &str = "youtube-history.json";
pub const SEARCHES_KEPT: usize = 40;
pub const WATCHED_KEPT: usize = 60;
pub const SAVED_KEPT: usize = 120;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HistorySearch {
    pub query: String,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryVideo {
    #[serde(flatten)]
    pub video: YoutubeVideo,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeHistory {
    pub searches: Vec<HistorySearch>,
    pub watched: Vec<HistoryVideo>,
    pub saved: Vec<HistoryVideo>,
}

fn history_path(app_data: &Path) -> PathBuf {
    app_data.join(HISTORY_FILE)
}

pub fn read_history(app_data: &Path) -> YoutubeHistory {
    std::fs::read(history_path(app_data))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_history(app_data: &Path, history: &YoutubeHistory) -> Result<(), String> {
    let path = history_path(app_data);
    let temp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(history).map_err(|e| e.to_string())?;
    std::fs::write(&temp, bytes)
        .map_err(|e| format!("the YouTube history could not be written: {e}"))?;
    std::fs::rename(&temp, &path)
        .map_err(|e| format!("the YouTube history could not be stored: {e}"))
}

/// One question, once: two spellings of it are one row, and the newest is first.
pub fn record_search(app_data: &Path, query: &str) -> Result<(), String> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(());
    }
    let mut history = read_history(app_data);
    let key = search_key(query);
    history.searches.retain(|entry| search_key(&entry.query) != key);
    history.searches.insert(
        0,
        HistorySearch { query: query.to_string(), at_ms: now_ms() },
    );
    history.searches.truncate(SEARCHES_KEPT);
    write_history(app_data, &history)
}

/// A video that was PLAYED, newest first, one row per video.
pub fn record_watch(app_data: &Path, video: &YoutubeVideo) -> Result<(), String> {
    let id = video.video_id.trim();
    if id.is_empty() {
        return Ok(());
    }
    let mut history = read_history(app_data);
    history.watched.retain(|entry| entry.video.video_id != id);
    history.watched.insert(
        0,
        HistoryVideo { video: video.clone(), at_ms: now_ms() },
    );
    history.watched.truncate(WATCHED_KEPT);
    write_history(app_data, &history)
}

/// A star this machine keeps. Answers what the video is NOW: saved or not.
pub fn toggle_saved(app_data: &Path, video: &YoutubeVideo) -> Result<bool, String> {
    let id = video.video_id.trim();
    if id.is_empty() {
        return Err("That row carries no video id, so it cannot be kept.".to_string());
    }
    let mut history = read_history(app_data);
    let was = history.saved.iter().any(|entry| entry.video.video_id == id);
    history.saved.retain(|entry| entry.video.video_id != id);
    if !was {
        history.saved.insert(
            0,
            HistoryVideo { video: video.clone(), at_ms: now_ms() },
        );
        history.saved.truncate(SAVED_KEPT);
    }
    write_history(app_data, &history)?;
    Ok(!was)
}

/// Clears the HISTORY and keeps the SAVED list: a star is something a person put
/// there on purpose, and "forget what I searched" must not delete it.
pub fn clear_history(app_data: &Path) -> Result<bool, String> {
    let mut history = read_history(app_data);
    let had = !history.searches.is_empty() || !history.watched.is_empty();
    history.searches.clear();
    history.watched.clear();
    write_history(app_data, &history)?;
    Ok(had)
}

/// Forget ONE row of the local record.
///
/// Clearing the whole history was the only way to drop a question somebody did
/// not mean to ask, and it took every other question and play with it. `kind`
/// names the list (`search` or `watched`); `key` names the row — a question's
/// own words, compared the way `record_search` dedupes them (so another SPELLING
/// is the same row), or a video id.
///
/// A star is deliberately NOT deletable here: "stop keeping this" is
/// `toggle_saved`, which answers whether the video is kept NOW, and a caller who
/// mistook this for an unstar would be told so rather than quietly told yes.
pub fn forget_history(app_data: &Path, kind: &str, key: &str) -> Result<bool, String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("Nothing to forget — that row carries no name.".to_string());
    }
    let mut history = read_history(app_data);
    let before = history.searches.len() + history.watched.len();
    match kind {
        "search" => {
            let wanted = search_key(key);
            history.searches.retain(|entry| search_key(&entry.query) != wanted);
        }
        "watched" => history.watched.retain(|entry| entry.video.video_id != key),
        other => {
            return Err(format!(
                "“{other}” is not a list this box forgets row by row — a kept video is removed by unstarring it."
            ))
        }
    }
    let after = history.searches.len() + history.watched.len();
    // Nothing matched: the file is left exactly as it is, so a press on a row
    // that is already gone cannot rewrite (or half-rewrite) the record.
    if after != before {
        write_history(app_data, &history)?;
    }
    Ok(after != before)
}

/// The watch URL for a video — used where the IFrame player cannot be embedded
/// (a page handed to the OS browser).
pub fn watch_url(video_id: &str) -> String {
    format!("https://www.youtube.com/watch?v={}", urlencode(video_id.trim()))
}

/// The IFrame player's URL. YouTube's terms require their player, so this is the
/// only way this app plays a video: nothing here fetches media bytes.
pub fn embed_url(video_id: &str) -> String {
    format!(
        "https://www.youtube.com/embed/{}?autoplay=1&rel=0&playsinline=1",
        urlencode(video_id.trim())
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A row can be forgotten ON ITS OWN: clearing the lot was the only way to
    /// drop a question somebody did not mean to ask, and it took every other
    /// question and play with it. The star is the row this must never touch.
    #[test]
    fn one_row_is_forgotten_without_losing_the_rest() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-youtube-forget-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let clip = |id: &str| YoutubeVideo {
            video_id: id.to_string(),
            title: format!("Clip {id}"),
            channel: String::new(),
            channel_id: String::new(),
            description: String::new(),
            published_at: None,
            thumbnail_url: None,
        };
        record_search(&dir, "cats").unwrap();
        record_search(&dir, "jazz").unwrap();
        record_watch(&dir, &clip("a")).unwrap();
        record_watch(&dir, &clip("b")).unwrap();
        toggle_saved(&dir, &clip("b")).unwrap();

        // Another SPELLING of the same question is the same row.
        assert!(forget_history(&dir, "search", "CATS").unwrap());
        assert!(forget_history(&dir, "watched", "a").unwrap());
        let kept = read_history(&dir);
        assert_eq!(kept.searches.len(), 1, "{kept:?}");
        assert_eq!(kept.searches[0].query, "jazz");
        assert_eq!(kept.watched.len(), 1, "{kept:?}");
        assert_eq!(kept.watched[0].video.video_id, "b");

        // A star is not a history row, a row already gone is a `false` rather
        // than a second write, and naming a star list says so outright.
        assert!(kept.saved.iter().any(|entry| entry.video.video_id == "b"));
        assert!(!forget_history(&dir, "search", "cats").unwrap());
        assert!(forget_history(&dir, "saved", "b").is_err());
        assert!(forget_history(&dir, "search", "   ").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The consent URL has to carry every parameter the flow depends on. Two of
    /// them are load-bearing beyond the obvious: without `access_type=offline`
    /// and `prompt=consent` Google returns no REFRESH token, so the box is
    /// signed out again an hour later.
    #[test]
    fn the_authorize_url_asks_for_an_offline_code_bound_to_this_redirect() {
        let url = authorize_url("abc.apps.googleusercontent.com", &callback_uri_for(8784), "st4te");
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"), "{url}");
        assert!(url.contains("client_id=abc.apps.googleusercontent.com"), "{url}");
        assert!(
            url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A8784%2Fyoutube%2Fcallback"),
            "the redirect is one encoded parameter: {url}"
        );
        assert!(url.contains("response_type=code"), "{url}");
        assert!(url.contains("access_type=offline"), "no refresh token without it: {url}");
        assert!(url.contains("prompt=consent"), "a re-consent still has to return one: {url}");
        assert!(
            url.contains("scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fyoutube"),
            "{url}"
        );
        assert!(url.contains("state=st4te"), "{url}");
    }

    /// The redirect is this box's loopback and nothing else, and a value that
    /// could break out of the HTML attribute never reaches the page.
    #[test]
    fn a_return_target_is_a_loopback_page_and_never_another_host() {
        for good in ["http://127.0.0.1:8780/youtube", "http://localhost:8780/youtube"] {
            assert_eq!(return_target(Some(good.to_string())).as_deref(), Some(good));
        }
        for bad in [
            "http://example.com/youtube",
            "http://192.0.2.237:8780/youtube",
            "http://127.0.0.1:8780/\"><script>",
            "javascript:alert(1)",
        ] {
            assert!(return_target(Some(bad.to_string())).is_none(), "{bad} was accepted");
        }
    }

    /// Every way the callback can go wrong is a sentence, and a foreign `state`
    /// stores nothing.
    #[test]
    fn a_callback_is_read_and_a_cancelled_or_foreign_one_says_so() {
        let code = parse_callback(
            "GET /youtube/callback?code=4/abc&state=st4te HTTP/1.1",
            "st4te",
        )
        .expect("a matching answer is a code");
        assert_eq!(code, "4/abc");

        let cancelled =
            parse_callback("GET /youtube/callback?error=access_denied HTTP/1.1", "st4te").unwrap_err();
        assert!(cancelled.contains("cancelled"), "{cancelled}");

        let mismatch = parse_callback(
            "GET /youtube/callback?error=redirect_uri_mismatch&error_description=bad+uri HTTP/1.1",
            "st4te",
        )
        .unwrap_err();
        assert!(mismatch.contains("Desktop app"), "it names the fix: {mismatch}");

        let foreign = parse_callback("GET /youtube/callback?code=x&state=other", "st4te").unwrap_err();
        assert!(foreign.contains("different state"), "{foreign}");

        let bare = parse_callback("GET /youtube/callback?state=st4te HTTP/1.1", "st4te").unwrap_err();
        assert!(bare.contains("no code"), "{bare}");

        let stateless = parse_callback("GET /youtube/callback?code=x", "st4te").unwrap_err();
        assert!(stateless.contains("without its state"), "{stateless}");
    }

    /// A token response is turned into an ABSOLUTE expiry (a relative one would
    /// look valid for ever), the refresh token is kept, and the scope list is
    /// split the way Google writes it.
    #[test]
    fn a_token_response_becomes_an_absolute_expiry_and_keeps_the_refresh_token() {
        let body = serde_json::json!({
            "access_token": "ya29.test",
            "expires_in": 3599,
            "refresh_token": "1//refresh",
            "scope": "https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.readonly"
        });
        let (access, refresh, expires, scopes) = token_fields(&body, 1_000_000).unwrap();
        assert_eq!(access, "ya29.test");
        assert_eq!(refresh.as_deref(), Some("1//refresh"));
        assert_eq!(expires, Some(1_000_000 + 3_599_000));
        assert_eq!(scopes.len(), 2);
        assert!(token_fields(&serde_json::json!({ "expires_in": 10 }), 0).is_err());
    }

    /// A session round-trips, the file is owner-only, and a corrupt or blank one
    /// reads as signed out rather than as a session with no channel.
    #[test]
    fn a_session_round_trips_and_a_corrupt_file_reads_as_signed_out() {
        let dir = std::env::temp_dir().join(format!("thedorey-yt-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = clear_session(&dir);
        assert!(read_session(&dir).is_none());

        let session = YoutubeSession {
            access_token: "ya29.test".into(),
            refresh_token: Some("1//refresh".into()),
            expires_at_ms: Some(now_ms() + 3_600_000),
            scopes: vec![SCOPES.to_string()],
            channel: YoutubeChannel {
                id: "UC123".into(),
                title: "Derek".into(),
                thumbnail_url: Some("https://yt3/avatar.jpg".into()),
            },
            signed_in_ms: now_ms(),
        };
        write_session(&dir, &session).unwrap();
        assert_eq!(read_session(&dir).unwrap(), session);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(session_file(&dir)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "the refresh token file is owner-only");
        }

        std::fs::write(session_file(&dir), b"{not json").unwrap();
        assert!(read_session(&dir).is_none(), "a corrupt file is signed out");
        std::fs::write(
            session_file(&dir),
            serde_json::to_vec(&YoutubeSession::default()).unwrap(),
        )
        .unwrap();
        assert!(read_session(&dir).is_none(), "a blank channel is not a session");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A refresh token keeps a session live after the access token has run out —
    /// it is renewed silently, so that is NOT `expired`. Only a session with
    /// nothing left to renew with is.
    #[test]
    fn a_refresh_token_keeps_a_session_signed_in_past_its_access_token() {
        let dir = std::env::temp_dir().join(format!("thedorey-yt-status-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = clear_session(&dir);
        let mut session = YoutubeSession {
            access_token: "ya29.old".into(),
            refresh_token: Some("1//refresh".into()),
            expires_at_ms: Some(now_ms() - 60_000),
            scopes: vec![SCOPES.to_string()],
            channel: YoutubeChannel { id: "UC1".into(), title: "Derek".into(), thumbnail_url: None },
            signed_in_ms: now_ms() - 7_200_000,
        };
        write_session(&dir, &session).unwrap();
        let live = status_with(true, false, &dir);
        assert!(live.signed_in, "a renewable session is signed in");
        assert!(!live.expired);

        session.refresh_token = None;
        write_session(&dir, &session).unwrap();
        let dead = status_with(true, false, &dir);
        assert!(!dead.signed_in);
        assert!(dead.expired);
        assert_eq!(dead.channel.as_ref().map(|channel| channel.title.as_str()), Some("Derek"));
        assert!(dead.note.is_some(), "an expired session says so");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The query YouTube is ASKED, not the answer: the embedding filter is a
    /// parameter on the request, and without it a result its owner has blocked
    /// from other sites is offered and then fails in the player with error 150
    /// ("playback on other websites has been disabled by the video owner").
    #[test]
    fn a_search_asks_only_for_videos_that_may_be_embedded() {
        let url = search_url("beatles", 20);
        assert!(url.contains("videoEmbeddable=true"), "got {url}");
        assert!(url.contains("type=video"), "the filter is a video-only one: {url}");
        assert!(url.contains("q=beatles"), "the words ride the query: {url}");
        assert!(url.contains("maxResults=20"), "the page's size is kept: {url}");
    }

    /// A search answer is read into the rows the page draws, and a channel or
    /// playlist that answered a `type=video` search is DROPPED rather than
    /// rendered as a video that cannot play.
    #[test]
    fn a_search_answer_becomes_playable_rows() {
        let body = serde_json::json!({
            "pageInfo": { "totalResults": 2 },
            "items": [
                { "id": { "kind": "youtube#video", "videoId": "dQw4w9WgXcQ" },
                  "snippet": { "title": "A video", "channelTitle": "A channel",
                               "description": "about it", "publishedAt": "2026-11-01T00:00:00Z",
                               "thumbnails": { "medium": { "url": "https://i.ytimg.com/vi/x/mq.jpg" } } } },
                { "id": { "kind": "youtube#channel", "channelId": "UC123" },
                  "snippet": { "title": "A channel, not a video" } },
                { "id": { "kind": "youtube#video", "videoId": "abc123" },
                  "snippet": { "title": "Second", "channelTitle": "C" } }
            ]
        });
        let videos = parse_search(&body);
        assert_eq!(videos.len(), 2, "the channel result is not a video");
        assert_eq!(videos[0].video_id, "dQw4w9WgXcQ");
        assert_eq!(videos[0].title, "A video");
        assert_eq!(videos[0].thumbnail_url.as_deref(), Some("https://i.ytimg.com/vi/x/mq.jpg"));
        assert_eq!(videos[1].video_id, "abc123");
        assert!(videos[1].thumbnail_url.is_none());
        assert!(parse_search(&serde_json::json!({})).is_empty());
    }

    /// Playlists carry their item count, and one without `contentDetails` reads
    /// as zero rather than as a failure.
    #[test]
    fn playlists_carry_their_count_and_privacy() {
        let body = serde_json::json!({
            "items": [
                { "id": "PL1",
                  "snippet": { "title": "Road trips", "thumbnails": { "high": { "url": "https://i/h.jpg" } } },
                  "contentDetails": { "itemCount": 7 },
                  "status": { "privacyStatus": "unlisted" } },
                { "id": "PL2", "snippet": { "title": "Later" } }
            ]
        });
        let lists = parse_playlists(&body);
        assert_eq!(lists.len(), 2);
        assert_eq!(lists[0].item_count, 7);
        assert_eq!(lists[0].privacy.as_deref(), Some("unlisted"));
        assert_eq!(lists[0].thumbnail_url.as_deref(), Some("https://i/h.jpg"));
        assert_eq!(lists[1].item_count, 0);
        assert!(lists[1].privacy.is_none());
    }

    /// The channel document names the account, and a document with no items is
    /// no channel at all.
    #[test]
    fn a_channel_document_names_the_account() {
        let body = serde_json::json!({
            "items": [ { "id": "UC123", "snippet": { "title": "TheDorey contributors",
                "thumbnails": { "default": { "url": "https://yt3/a.jpg" } } } } ]
        });
        let channel = parse_channel(&body).unwrap();
        assert_eq!(channel.id, "UC123");
        assert_eq!(channel.title, "TheDorey contributors");
        assert_eq!(channel.thumbnail_url.as_deref(), Some("https://yt3/a.jpg"));
        assert!(parse_channel(&serde_json::json!({ "items": [] })).is_none());
    }

    /// The four refusals a person actually meets each name the fix, because the
    /// generic body is a wall of JSON with the reason three levels down.
    #[test]
    fn a_refusal_names_the_thing_to_do_about_it() {
        let quota = api_error(403, "quotaExceeded", "The request cannot be completed because you have exceeded your quota.");
        assert!(quota.contains("quota is spent"), "{quota}");
        assert!(quota.contains("midnight Pacific"), "{quota}");
        let no_channel = api_error(401, "youtubeSignupRequired", "");
        assert!(no_channel.contains("no YouTube channel"), "{no_channel}");
        let unconfigured = api_error(403, "accessNotConfigured", "YouTube Data API v3 has not been used");
        assert!(unconfigured.contains("not enabled"), "{unconfigured}");
        let other = api_error(500, "", "backend error");
        assert!(other.contains("500"), "{other}");
    }

    /// A playlist a person asked for is theirs: private unless they say
    /// otherwise, and a typo is refused rather than silently publishing.
    #[test]
    fn a_privacy_typo_is_refused_and_the_default_is_private() {
        assert_eq!(privacy_arg(None).unwrap(), "private");
        assert_eq!(privacy_arg(Some("")).unwrap(), "private");
        assert_eq!(privacy_arg(Some("Public")).unwrap(), "public");
        assert_eq!(privacy_arg(Some("unlisted")).unwrap(), "unlisted");
        assert!(privacy_arg(Some("shared")).unwrap_err().contains("not “shared”"));
    }

    /// Playback goes through YouTube's own player: the embed URL is what the
    /// page frames, and the watch URL is the fallback for a browser.
    #[test]
    fn a_video_is_played_through_youtubes_own_player() {
        assert_eq!(
            embed_url("dQw4w9WgXcQ"),
            "https://www.youtube.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&playsinline=1"
        );
        assert_eq!(watch_url("dQw4w9WgXcQ"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    }

    /// The client is saved or cleared as a PAIR, so a half-configured app can
    /// never look ready.
    #[test]
    fn a_client_is_saved_and_cleared_as_a_pair() {
        let dir = std::env::temp_dir().join(format!("thedorey-yt-client-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("t.db")).expect("a store");
        assert!(!configured(&store));
        assert!(set_client(&store, Some("id.apps.googleusercontent.com".into()), Some("secret".into())).unwrap());
        assert!(configured(&store));
        assert_eq!(credentials(&store).unwrap().0, "id.apps.googleusercontent.com");
        assert!(!set_client(&store, Some("only-an-id".into()), None).unwrap());
        assert!(!configured(&store), "one half is not a client");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An API key is the ANONYMOUS credential: it makes a search possible with
    /// nobody signed in, which is the point of the mode. It is trimmed on save,
    /// answered back only as a boolean, and clearing it is what stops a search
    /// again.
    #[test]
    fn an_api_key_makes_a_search_possible_with_no_account() {
        // The store's own answer, never the process environment: mutating that
        // races every other test's `var()` read (see `api_key_from`).
        let stored = |store: &Store| api_key_from(None, store.pref_get(API_KEY_PREF).ok().flatten());

        // A deployment override beats a pasted key, and both are trimmed.
        assert_eq!(
            api_key_from(Some("  env-key  ".into()), Some("pref-key".into())).as_deref(),
            Some("env-key")
        );
        assert_eq!(api_key_from(None, Some("pref-key".into())).as_deref(), Some("pref-key"));
        assert_eq!(api_key_from(Some("   ".into()), None), None, "blank is not a key");

        let dir = std::env::temp_dir().join(format!("thedorey-yt-key-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("t.db")).expect("a store");
        assert_eq!(stored(&store), None);
        // The page's own read agrees, whatever the environment says: with no
        // account and nothing stored the shell cannot search.
        if std::env::var(API_KEY_ENV).is_err() {
            assert!(!keyed(&store));
            assert!(!searchable(&store, &dir), "no account and no key searches nothing");
        }

        assert!(set_api_key(&store, Some("  AIzaSy-test  ".into())).unwrap());
        assert_eq!(stored(&store).as_deref(), Some("AIzaSy-test"));
        assert!(keyed(&store));
        assert!(searchable(&store, &dir), "a key needs no account");

        assert!(!set_api_key(&store, Some("   ".into())).unwrap());
        assert_eq!(stored(&store), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A search with neither credential says what to add — and names BOTH ways,
    /// because an API key and a Google sign-in buy different things.
    #[test]
    fn a_search_with_neither_credential_names_both_ways() {
        let dir = std::env::temp_dir().join(format!("thedorey-yt-auth-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("t.db")).expect("a store");
        // Only while nothing answers from the environment: a box that exports
        // the key HAS a credential, and mutating that to test its absence is
        // what broke another module's tests.
        if std::env::var(API_KEY_ENV).is_err() {
            let error = anonymous_key(&store, false).unwrap_err();
            assert!(error.contains("API key"), "{error}");
            assert!(error.contains("sign in"), "{error}");
        }
        let _ = set_api_key(&store, Some("key".into()));
        assert_eq!(anonymous_key(&store, false).unwrap().as_deref(), Some("key"));
        // An account is the better credential, so it wins over the key.
        assert!(anonymous_key(&store, true).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The local history is one row per QUESTION and per VIDEO, newest first,
    /// and clearing it keeps the stars somebody put there on purpose.
    #[test]
    fn the_local_history_keeps_one_row_per_question_and_video() {
        let dir = std::env::temp_dir().join(format!("thedorey-yt-hist-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        record_search(&dir, "cats playing").unwrap();
        record_search(&dir, "Cats  Playing").unwrap();
        record_search(&dir, "dogs").unwrap();
        let history = read_history(&dir);
        assert_eq!(history.searches.len(), 2, "two spellings are one question");
        assert_eq!(history.searches[0].query, "dogs", "newest first");

        let video = YoutubeVideo {
            video_id: "abc123".into(),
            title: "A video".into(),
            ..Default::default()
        };
        record_watch(&dir, &video).unwrap();
        record_watch(&dir, &video).unwrap();
        assert_eq!(read_history(&dir).watched.len(), 1, "one row per video");

        assert!(toggle_saved(&dir, &video).unwrap(), "the first press keeps it");
        assert_eq!(read_history(&dir).saved.len(), 1);
        assert!(!toggle_saved(&dir, &video).unwrap(), "the second takes it back");
        assert!(read_history(&dir).saved.is_empty());
        assert!(toggle_saved(&dir, &video).unwrap());

        assert!(clear_history(&dir).unwrap(), "there was history to clear");
        let after = read_history(&dir);
        assert!(after.searches.is_empty());
        assert!(after.watched.is_empty());
        assert_eq!(after.saved.len(), 1, "a star is not history");
        assert!(!clear_history(&dir).unwrap(), "clearing twice does nothing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A history file that cannot be parsed reads as EMPTY rather than as an
    /// error: what somebody searched for is not worth failing a page over.
    #[test]
    fn a_corrupt_history_reads_as_empty() {
        let dir = std::env::temp_dir().join(format!("thedorey-yt-badhist-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(history_path(&dir), b"{not json").unwrap();
        let history = read_history(&dir);
        assert_eq!(history, YoutubeHistory::default());
        assert!(history.searches.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// The kept-search file, pinned without a network: what a repeat costs (nothing),
/// what two spellings of one question are (one entry), whose answer it is (the
/// account), how old an answer stops counting, and what signing out forgets.
#[cfg(test)]
mod search_cache_tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-yt-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    fn page(query: &str, title: &str) -> YoutubeSearchPage {
        YoutubeSearchPage {
            query: query.to_string(),
            videos: vec![YoutubeVideo {
                video_id: "abc".into(),
                title: title.into(),
                ..Default::default()
            }],
            total: 1,
            note: None,
        }
    }

    #[test]
    fn a_repeat_question_is_kept_per_account_and_two_spellings_are_one_charge() {
        let dir = scratch("keep");
        remember_search(&dir, "UC1", &page("Cats  playing", "A cats video"));
        // Case and stray spacing are the same question, so it costs nothing again.
        let (kept, age) = cached_search(&dir, "UC1", "cats playing").expect("kept answer");
        assert_eq!(kept.videos[0].title, "A cats video");
        assert_eq!(kept.query, "Cats  playing");
        assert!(age >= 0);
        // Another account is another person's answer.
        assert!(cached_search(&dir, "UC2", "cats playing").is_none());
        // Asking again REPLACES the row instead of stacking a duplicate.
        remember_search(&dir, "UC1", &page("cats playing", "Second"));
        assert_eq!(read_search_cache(&dir).len(), 1);
        assert_eq!(
            cached_search(&dir, "UC1", "cats playing").unwrap().0.videos[0].title,
            "Second"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_old_answer_and_a_signed_out_box_keep_nothing() {
        let dir = scratch("forget");
        remember_search(&dir, "", &page("jazz", "A jazz video"));
        // Age it past the window: an afternoon-old answer is not a search.
        let mut entries = read_search_cache(&dir);
        entries[0].at_ms -= SEARCH_CACHE_TTL_MS + 1000;
        write_search_cache(&dir, &entries);
        assert!(cached_search(&dir, "", "jazz").is_none());
        remember_search(&dir, "", &page("jazz", "A jazz video"));
        assert!(cached_search(&dir, "", "jazz").is_some());
        forget_searches(&dir);
        assert!(read_search_cache(&dir).is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_empty_question_is_never_cached() {
        let dir = scratch("empty");
        remember_search(&dir, "UC1", &page("   ", "nothing"));
        assert!(read_search_cache(&dir).is_empty());
        assert!(cached_search(&dir, "UC1", "  ").is_none());
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod account_sentence_tests {
    use super::*;

    fn day(units: i64, searches: i64) -> QuotaDay {
        QuotaDay { day: day_index(now_ms()), units, searches }
    }

    fn list(id: &str, title: &str, items: u32) -> YoutubePlaylist {
        YoutubePlaylist {
            id: id.into(),
            title: title.into(),
            item_count: items,
            privacy: Some("private".into()),
            thumbnail_url: None,
        }
    }

    /// A spoken answer is ONE sentence pair, in searches, naming what the
    /// playlists hold — the question "what have I got?" answered without a press.
    #[test]
    fn a_signed_in_account_is_named_with_its_searches_and_its_playlists() {
        let quota = quota_from(&day(200, 2), day_index(now_ms()));
        let lists = [list("PL1", "Road trips", 3), list("PL2", "Jazz", 0)];
        let said = account_sentence(true, Some("Derek"), &quota, &lists);
        assert!(said.contains("as Derek"), "{said}");
        assert!(said.contains("98 of 100 searches"), "{said}");
        assert!(said.contains("Road trips (3 videos)"), "{said}");
        assert!(said.contains("Jazz (empty)"), "{said}");
        assert!(said.contains("2 playlist(s)"), "{said}");
    }

    /// A long shelf says so instead of reading twenty titles aloud.
    #[test]
    fn a_long_shelf_says_how_many_it_did_not_name() {
        let quota = quota_from(&day(0, 0), day_index(now_ms()));
        let lists: Vec<YoutubePlaylist> =
            (0..7).map(|i| list(&format!("PL{i}"), &format!("List {i}"), 1)).collect();
        let said = account_sentence(true, Some("Derek"), &quota, &lists);
        assert!(said.contains("7 playlist(s)"), "{said}");
        assert!(said.contains("and 2 more"), "{said}");
        assert!(!said.contains("List 5"), "names only the first few: {said}");
    }

    /// Nobody signed in is a SETUP answer, and an expired session keeps the name
    /// so the person knows which account needs the press.
    #[test]
    fn a_box_with_nobody_signed_in_says_what_to_do() {
        let quota = quota_from(&day(0, 0), day_index(now_ms()));
        let nobody = account_sentence(false, None, &quota, &[]);
        assert!(nobody.contains("not signed in"), "{nobody}");
        assert!(nobody.contains("YouTube page"), "{nobody}");
        let expired = account_sentence(false, Some("Derek"), &quota, &[]);
        assert!(expired.contains("expired"), "{expired}");
        assert!(expired.contains("Derek"), "{expired}");
    }

    /// An empty shelf is an answer, not a silence.
    #[test]
    fn a_signed_in_account_with_no_playlists_says_so() {
        let quota = quota_from(&day(0, 0), day_index(now_ms()));
        let said = account_sentence(true, Some("Derek"), &quota, &[]);
        assert!(said.contains("no playlists yet"), "{said}");
    }
}

/// The listener is a FIXED port, so anything on this host can reach it — and a
/// stranger's request must cost the sign-in nothing.
#[cfg(test)]
mod callback_listener_tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::Duration;

    use super::wait_for_request;

    #[test]
    fn a_stranger_at_the_callback_port_does_not_end_the_sign_in() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("a free port");
        listener.set_nonblocking(true).expect("non-blocking");
        let port = listener.local_addr().expect("an address").port();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            // Not ours: a different state.
            let mut stranger = TcpStream::connect(("127.0.0.1", port)).expect("connect");
            let _ = stranger.write_all(b"GET /youtube/callback?code=x&state=not-ours HTTP/1.1\r\n\r\n");
            let _ = stranger.flush();
            let mut sink = [0u8; 2048];
            let _ = stranger.read(&mut sink);
            std::thread::sleep(Duration::from_millis(100));
            // The genuine answer, still arriving.
            let mut ours = TcpStream::connect(("127.0.0.1", port)).expect("connect");
            let _ = ours.write_all(b"GET /youtube/callback?code=4/real&state=st4te HTTP/1.1\r\n\r\n");
            let _ = ours.flush();
        });
        let (_stream, outcome) = wait_for_request(listener, "st4te").expect("the flow stays open");
        assert_eq!(outcome.expect("the real answer is a code"), "4/real");
    }
}

include!("youtube_browse_impl.rs");
// One channel's uploads, paged, and an analysis per episode — see the module
// comment there for why the analysis is the DESCRIPTION's chapters rather than a
// transcript (YouTube publishes captions to their owner only).
include!("youtube_episodes_impl.rs");

include!("youtube_audio_impl.rs");
