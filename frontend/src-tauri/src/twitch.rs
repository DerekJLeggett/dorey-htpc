// TWITCH — searching and playing VIDEOS, on the app's OWN Twitch application.
//
// Twitch's developer console mints two kinds of app, and this module speaks
// both, because which one a person registered is not something the app can
// choose for them:
//
//  * **Confidential** (the console's "New Secret" button) has a client id AND
//    a secret. Every call here reads public data, so there is no person to
//    sign in: `client_credentials` mints an APP access token from the pair and
//    that token is the whole story.
//  * **Public** has ONLY a client id, and Twitch limits those to the DEVICE
//    CODE GRANT: the shell asks Twitch for a code, the page shows it, a person
//    types it on twitch.tv/activate from any phone, and the shell polls until
//    Twitch answers with a user token (plus a refresh token, so the box never
//    needs that person again). No secret, no listener, no password here.
//
// Either way no scope is asked for and nothing about anybody's account is
// read: Helix's search and video endpoints are public data. That is the
// contrast with `youtube.rs` next door, where a playlist belongs to an account
// and the OAuth dance is the point.
//
// Two facts shape what "search" can mean, and the page says both:
//
//  * **Helix has no video-title search.** `search/channels` and
//    `search/categories` are the searchable nouns; `/videos` then lists one
//    channel's or one category's VODs. So the page searches PEOPLE and GAMES,
//    and a press on either lists that entity's videos. A title search would be
//    an invented endpoint.
//  * **Playback is Twitch's own embed.** The IFrame player is what their terms
//    require and what actually works, and it needs the page's hostname in its
//    `parent` parameter — which is why the URL is built in the WEBVIEW (it is
//    the only place that knows the origin this box is being viewed on) rather
//    than here.
//
// The token is cached in the app-data dir and renewed shortly before it
// expires: an app token lasts ~60 days, so minting one per page load would be
// both slow and rude. Nothing else is written — there is no history, no watch
// record and no account.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::store::{now_ms, Store};

/// The client pair from the Twitch developer console (Applications → your app
/// → Manage). Like every other credential in this app it is a pref (there is no
/// keyring on a kiosk) with a deployment override for a headless box.
pub const CLIENT_ID_PREF: &str = "twitch_client_id";
pub const CLIENT_SECRET_PREF: &str = "twitch_client_secret";
const CLIENT_ID_ENV: &str = "TWITCH_CLIENT_ID";
const CLIENT_SECRET_ENV: &str = "TWITCH_CLIENT_SECRET";

const TOKEN_URL: &str = "https://id.twitch.tv/oauth2/token";
/// Where a Public app asks for a device code (no credential beyond the id).
const DEVICE_URL: &str = "https://id.twitch.tv/oauth2/device";
/// Twitch's own grant type for the device flow's second half.
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Twitch's polling interval when the answer names none (their docs say 5 s).
const DEFAULT_DEVICE_INTERVAL: i64 = 5;
const HELIX: &str = "https://api.twitch.tv/helix";
const TIMEOUT: Duration = Duration::from_secs(25);

/// Renew this long before the token runs out, so a call never races the expiry
/// it just checked.
const TOKEN_MARGIN_MS: i64 = 60_000;

/// How long a repeat answer is served from memory. The app token is free but
/// Twitch rate-limits per minute, and a person presses a channel, goes back and
/// presses it again: the second press should cost nothing.
const CACHE_TTL_MS: i64 = 10 * 60 * 1000;
/// The live strip changes on the scale of a broadcast, not a button press — and
/// the dashboard reads it on every open, so two minutes keeps "who is live"
/// fresh without spending a call per landing.
const LIVE_TTL_MS: i64 = 2 * 60 * 1000;
/// A session's cache is bounded: typed queries are few, and the oldest entry is
/// dropped when this is reached.
const CACHE_MAX: usize = 48;

pub const DEFAULT_RESULTS: u32 = 24;
/// Helix's own ceiling for `first`.
pub const MAX_RESULTS: u32 = 100;

/// The sentence the page shows about what Twitch's API can be asked, carried in
/// the status answer so a page cannot drift from the shell's own wording.
pub const SEARCH_NOTE: &str = "Twitch's API searches CHANNELS and CATEGORIES, not video titles: pick a channel or a game \
and the videos below it are that entity's VODs (broadcasts, highlights and uploads). Playback is Twitch's own player — \
the app never fetches a stream.";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchStatus {
    /// A client ID is set — enough to search once a token exists.
    pub configured: bool,
    /// A client SECRET is also set, so a Confidential app can mint an app
    /// access token with no sign-in at all.
    pub can_mint: bool,
    /// A client id is set with no secret and no usable token: a Public app,
    /// which Twitch only lets in through the device code flow.
    pub needs_authorization: bool,
    /// A usable access token is held (an app token, or one the device flow
    /// returned and the shell renews with its refresh token).
    pub connected: bool,
    pub expires_at_ms: Option<i64>,
    pub search_note: String,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchChannel {
    /// The broadcaster's user id — what `/videos?user_id=` takes.
    pub id: String,
    /// The login (the name in a twitch.tv URL).
    pub login: String,
    pub display_name: String,
    pub game_name: String,
    pub title: String,
    pub thumbnail_url: Option<String>,
    pub is_live: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchCategory {
    /// The game/category id — what `/videos?game_id=` takes.
    pub id: String,
    pub name: String,
    pub box_art_url: Option<String>,
}

/// A game/category as Twitch's `/helix/games` answers it. The `igdb_id` is the
/// stable identity behind the name — Twitch renames categories, and IGDB's id
/// is what a catalogue keyed elsewhere would join on.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchGame {
    pub id: String,
    pub name: String,
    pub box_art_url: Option<String>,
    pub igdb_id: Option<String>,
}

/// A channel that is LIVE right now, from `/helix/streams`.
///
/// This is a CHANNEL, not a video: Twitch's embed takes `?channel=<login>` for
/// a live stream and `?video=v<id>` for a VOD, which is why the page keeps the
/// live strip beside the video grid rather than mixing the two.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchStream {
    pub id: String,
    pub user_id: String,
    /// The login the live embed takes (`?channel=`).
    pub user_login: String,
    pub user_name: String,
    pub game_id: String,
    pub game_name: String,
    pub title: String,
    pub viewer_count: u64,
    pub started_at: Option<String>,
    pub thumbnail_url: Option<String>,
    pub language: Option<String>,
    pub is_mature: bool,
}

/// A channel this profile follows ON THIS BOX.
///
/// A follow is a row in the app's own SQLite — nothing is written to Twitch, no
/// account is involved, and the pair of commands that read it work with no
/// client credential at all. `live` and its three fields come from the live
/// read, never from the row: who is on air is a fact about this minute.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchFollow {
    pub channel_id: String,
    pub login: String,
    pub display_name: String,
    pub thumbnail_url: Option<String>,
    pub added_ms: i64,
    pub live: bool,
    pub viewers: u64,
    pub stream_title: Option<String>,
    pub game_name: Option<String>,
}

/// The stored row, without live state — that half is a network read.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TwitchFollowRow {
    pub channel_id: String,
    pub login: String,
    pub display_name: String,
    pub thumbnail_url: Option<String>,
    pub added_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchVideo {
    pub id: String,
    pub title: String,
    pub channel: String,
    pub channel_login: String,
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub published_at: Option<String>,
    /// Parsed from Twitch's `3h8m33s`, so the page never parses a duration.
    pub duration_seconds: u64,
    pub view_count: u64,
    /// `archive` | `highlight` | `upload` — the three shapes Twitch serves.
    pub kind: String,
    /// Twitch's `viewable`: anything but `public` cannot be embedded here.
    pub viewable: String,
    pub language: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchVideoPage {
    pub videos: Vec<TwitchVideo>,
    /// The channels live on this entity right now. Empty when that extra read
    /// found none or did not answer — the videos are the answer, the strip is
    /// extra.
    pub streams: Vec<TwitchStream>,
    /// Twitch's cursor for the page after this one; `null` on the last.
    pub cursor: Option<String>,
    /// The game these videos belong to, when the list was asked for by game.
    /// `None` for a channel's videos (a channel is not a game) and when the
    /// extra `/helix/games` read did not answer — the videos are the answer,
    /// the card is extra.
    pub game: Option<TwitchGame>,
}

/// The token as it is kept on disk.
///
/// An APP token (a Confidential client's `client_credentials` exchange) has no
/// refresh half — a dead one is simply re-minted. A Public client's device
/// flow DOES return one, and it is what keeps a kiosk working for weeks
/// without a person: `client_id` is stored beside it because a refresh is a
/// request FOR that client, and the id saved later in About may not be the one
/// this token belongs to.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StoredToken {
    access_token: String,
    expires_at_ms: i64,
    refresh_token: Option<String>,
    client_id: Option<String>,
}

type Cache<T> = Mutex<HashMap<String, (i64, T)>>;

fn cache_fresh(at: i64, now: i64, ttl: i64) -> bool {
    now.saturating_sub(at) < ttl
}

fn cache_get<T: Clone>(
    slot: &'static OnceLock<Cache<T>>,
    key: &str,
    now: i64,
    ttl: i64,
) -> Option<T> {
    let map = slot.get_or_init(|| Mutex::new(HashMap::new()));
    let guard = map.lock().ok()?;
    let (at, value) = guard.get(key)?;
    cache_fresh(*at, now, ttl).then(|| value.clone())
}

fn cache_put<T>(slot: &'static OnceLock<Cache<T>>, key: String, value: T, now: i64) {
    let map = slot.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut guard) = map.lock() else {
        return;
    };
    if guard.len() >= CACHE_MAX {
        if let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, (at, _))| *at)
            .map(|(key, _)| key.clone())
        {
            guard.remove(&oldest);
        }
    }
    guard.insert(key, (now, value));
}

fn channel_cache() -> &'static OnceLock<Cache<Vec<TwitchChannel>>> {
    static SLOT: OnceLock<Cache<Vec<TwitchChannel>>> = OnceLock::new();
    &SLOT
}

fn category_cache() -> &'static OnceLock<Cache<Vec<TwitchCategory>>> {
    static SLOT: OnceLock<Cache<Vec<TwitchCategory>>> = OnceLock::new();
    &SLOT
}

fn page_cache() -> &'static OnceLock<Cache<TwitchVideoPage>> {
    static SLOT: OnceLock<Cache<TwitchVideoPage>> = OnceLock::new();
    &SLOT
}

fn game_cache() -> &'static OnceLock<Cache<Vec<TwitchGame>>> {
    static SLOT: OnceLock<Cache<Vec<TwitchGame>>> = OnceLock::new();
    &SLOT
}

fn live_cache() -> &'static OnceLock<Cache<Vec<TwitchStream>>> {
    static SLOT: OnceLock<Cache<Vec<TwitchStream>>> = OnceLock::new();
    &SLOT
}

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// The rule `credentials` applies, with all four sources handed in.
///
/// Split out for the reason `youtube::api_key_from` is: `std::env::set_var` is
/// unsound against another thread's reads, so a test that priced precedence by
/// mutating the process environment would be a race, not a test.
pub fn credentials_from(
    env_id: Option<String>,
    env_secret: Option<String>,
    pref_id: Option<String>,
    pref_secret: Option<String>,
) -> Option<(String, String)> {
    let id = clean(env_id).or_else(|| clean(pref_id))?;
    let secret = clean(env_secret).or_else(|| clean(pref_secret))?;
    Some((id, secret))
}

/// The client pair: the deployment env first, then the page's own fields.
pub fn credentials(store: &Store) -> Option<(String, String)> {
    credentials_from(
        std::env::var(CLIENT_ID_ENV).ok(),
        std::env::var(CLIENT_SECRET_ENV).ok(),
        store.pref_get(CLIENT_ID_PREF).ok().flatten(),
        store.pref_get(CLIENT_SECRET_PREF).ok().flatten(),
    )
}

/// The client ID alone, from the same two sources and in the same order. This
/// is the whole credential a Public app has, so everything the device flow
/// needs is read through here rather than through `credentials`.
pub fn client_id_from(env_id: Option<String>, pref_id: Option<String>) -> Option<String> {
    clean(env_id).or_else(|| clean(pref_id))
}

pub fn client_id(store: &Store) -> Option<String> {
    client_id_from(
        std::env::var(CLIENT_ID_ENV).ok(),
        store.pref_get(CLIENT_ID_PREF).ok().flatten(),
    )
}

/// A secret is set on top of the id — i.e. this is a Confidential app, which
/// can mint an app token without asking anybody.
pub fn has_secret(store: &Store) -> bool {
    credentials(store).is_some()
}

/// Never the secret itself — the one thing an IPC answer must not contain.
pub fn configured(store: &Store) -> bool {
    client_id(store).is_some()
}

/// Save (or clear) the client credentials.
///
/// An id ALONE is a complete Public app and is saved as one: Twitch limits a
/// Public client to the device code flow, so asking for a secret it does not
/// have is how a correctly registered app looks broken. A secret without an id
/// is still refused — there is nothing to send it to — and an empty pair clears
/// BOTH, so a half-set app can never look ready. The cached token goes with
/// any change, because a token minted by (or authorized for) a replaced client
/// is not this app's any more.
pub fn set_client(
    store: &Store,
    app_data: &Path,
    client_id: Option<String>,
    secret: Option<String>,
) -> Result<bool, String> {
    let id = clean(client_id);
    let secret = clean(secret);
    match (id, secret) {
        (Some(id), Some(secret)) => {
            store.pref_set(CLIENT_ID_PREF, &id)?;
            store.pref_set(CLIENT_SECRET_PREF, &secret)?;
            forget_token(app_data);
            Ok(true)
        }
        // A Public app: the id is the whole credential.
        (Some(id), None) => {
            store.pref_set(CLIENT_ID_PREF, &id)?;
            store.pref_set(CLIENT_SECRET_PREF, "")?;
            forget_token(app_data);
            Ok(true)
        }
        (None, None) => {
            store.pref_set(CLIENT_ID_PREF, "")?;
            store.pref_set(CLIENT_SECRET_PREF, "")?;
            forget_token(app_data);
            Ok(false)
        }
        (None, Some(_)) => Err(
            "Twitch needs the client id — the secret is only the second half of a Confidential app, and there is \
             nothing to send it to on its own"
                .to_string(),
        ),
    }
}

fn token_file(app_data: &Path) -> PathBuf {
    app_data.join("twitch-token.json")
}

fn forget_token(app_data: &Path) {
    let path = token_file(app_data);
    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(path.with_extension("json.tmp"));
}

/// The stored record whatever its state — a missing or corrupt file reads as
/// none. The renewal path needs an EXPIRED token's refresh half, which is the
/// one thing `read_token` deliberately never hands back.
fn read_stored(app_data: &Path) -> Option<StoredToken> {
    let bytes = std::fs::read(token_file(app_data)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// A missing or corrupt file reads as no token, and so does one that expires
/// inside `TOKEN_MARGIN_MS` — that is the renewal, not a failure.
fn read_token(app_data: &Path, now: i64) -> Option<StoredToken> {
    let token = read_stored(app_data)?;
    if token.access_token.trim().is_empty() || token.expires_at_ms <= now + TOKEN_MARGIN_MS {
        return None;
    }
    Some(token)
}

fn write_token(app_data: &Path, token: &StoredToken) -> bool {
    let path = token_file(app_data);
    let Ok(text) = serde_json::to_vec_pretty(token) else {
        return false;
    };
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, text).is_err() {
        return false;
    }
    std::fs::rename(&temp, &path).is_ok()
}

/// `{"access_token":…,"expires_in":5011271}` → the record to keep. Pure, so the
/// relative-lifetime conversion is pinned: a token kept with `expires_in` would
/// look valid for ever.
pub fn token_record(body: &serde_json::Value, now: i64) -> Result<StoredToken, String> {
    let access = body
        .get("access_token")
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "Twitch answered the token request without an access token".to_string())?;
    let seconds = body
        .get("expires_in")
        .and_then(|value| value.as_i64())
        .filter(|seconds| *seconds > 0)
        .unwrap_or(0);
    Ok(StoredToken {
        access_token: access.to_string(),
        // A response with no lifetime is usable NOW and re-minted next time; it
        // must never be stored as valid for ever.
        expires_at_ms: now + seconds * 1000,
        // Only the device flow returns one; an app token has no refresh half.
        refresh_token: text_at(body, &["refresh_token"]).map(str::to_string),
        client_id: None,
    })
}

/// The sentence a Public app's box gets when it has an id but no token.
pub const NEEDS_AUTHORIZATION: &str = "This Twitch client needs authorizing: a Public app has only a client id, and Twitch lets it in through \
the device code flow. Open /twitch and press Authorize, then type the code on twitch.tv/activate — no secret is \
involved, and the shell renews the token afterwards on its own.";

/// A usable token, in the order that costs the least: the one on disk, then a
/// silent renewal of an expired USER token (the device flow's refresh half,
/// which needs no person and no secret), then a `client_credentials` mint for a
/// Confidential app — and only then the sentence saying a Public app needs its
/// one code typed somewhere.
async fn access_token(store: &Store, app_data: &Path) -> Result<String, String> {
    let now = now_ms();
    if let Some(token) = read_token(app_data, now) {
        return Ok(token.access_token);
    }
    // An expired token may still be renewable. A refresh failure is NOT the
    // answer while a secret could mint a fresh one and is not itself a reason
    // to stop: the fall-throughs below are the precedence.
    if let Some(stored) = read_stored(app_data) {
        let refresh = stored.refresh_token.as_deref().map(str::trim).unwrap_or("");
        let owner = stored
            .client_id
            .clone()
            .or_else(|| client_id(store));
        if !refresh.is_empty() {
            if let Some(owner) = owner {
                if let Ok(token) = renew_token(store, app_data, refresh, &owner).await {
                    return Ok(token.access_token);
                }
            }
        }
    }
    if let Some((id, secret)) = credentials(store) {
        let token = mint_token(&id, &secret).await?;
        write_token(app_data, &token);
        return Ok(token.access_token);
    }
    Err(NEEDS_AUTHORIZATION.to_string())
}

/// The `client_credentials` exchange itself: no store, no cache, so a live probe
/// can walk the real request from an env pair and the app path cannot drift
/// from it.
async fn mint_token(client_id: &str, secret: &str) -> Result<StoredToken, String> {
    let response = reqwest::Client::new()
        .post(TOKEN_URL)
        .header("Accept", "application/json")
        .timeout(TIMEOUT)
        .form(&[
            ("client_id", client_id),
            ("client_secret", secret),
            ("grant_type", "client_credentials"),
        ])
        .send()
        .await
        .map_err(|error| format!("Twitch did not answer the token request: {error}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let payload: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let message = payload
            .get("message")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        return Err(api_error(status.as_u16(), &message));
    }
    token_record(&payload, now_ms())
}

/// Renew a USER token with the refresh half the device flow returned.
///
/// A Public app has no secret, and Twitch accepts that: `client_id` plus the
/// refresh token is the whole request. A Confidential app's user token does
/// need its secret, so one is included when this box has it.
async fn renew_token(
    store: &Store,
    app_data: &Path,
    refresh: &str,
    owner: &str,
) -> Result<StoredToken, String> {
    let secret = credentials(store).map(|(_, secret)| secret);
    let client = reqwest::Client::new();
    let request = client
        .post(TOKEN_URL)
        .header("Accept", "application/json")
        .timeout(TIMEOUT);
    let request = match secret.as_deref() {
        Some(secret) => request.form(&[
            ("client_id", owner),
            ("client_secret", secret),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh),
        ]),
        None => request.form(&[
            ("client_id", owner),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh),
        ]),
    };
    let response = request
        .send()
        .await
        .map_err(|error| format!("Twitch did not answer the token renewal: {error}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let payload: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let message = payload
            .get("message")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        return Err(api_error(status.as_u16(), &message));
    }
    let mut token = token_record(&payload, now_ms())?;
    token.client_id = Some(owner.to_string());
    // A renewal that does not rotate the refresh token must KEEP the old one,
    // or the next expiry would have nothing to renew with.
    if token.refresh_token.is_none() {
        token.refresh_token = Some(refresh.to_string());
    }
    write_token(app_data, &token);
    Ok(token)
}

/// What a Public app's page shows while it waits for somebody to type the code:
/// the code, where to type it, and how long it lasts. The `device_code` itself
/// never leaves this module — it is the secret half of the exchange.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchDeviceStart {
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: i64,
    pub interval: i64,
}

/// One answer to "has this code been approved yet?". `state` is `pending`,
/// `slow_down` (keep waiting, poll less often), `authorized`, `expired` or
/// `denied`; `status` is the shell's state AFTER the check, so the page can
/// redraw from one answer instead of asking twice.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TwitchDevicePoll {
    pub state: String,
    pub note: Option<String>,
    pub status: TwitchStatus,
}

#[derive(Clone)]
struct PendingDevice {
    device_code: String,
    client_id: String,
    expires_at_ms: i64,
    interval_secs: i64,
}

fn pending_device() -> &'static Mutex<Option<PendingDevice>> {
    static SLOT: OnceLock<Mutex<Option<PendingDevice>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn clear_pending() {
    if let Ok(mut guard) = pending_device().lock() {
        *guard = None;
    }
}

/// Twitch's device-flow refusal as a state. It answers a 400 with a `message`
/// field rather than an OAuth `error` code, so the sentence is all there is to
/// read — and an unknown one is `""`, where the caller surfaces the refusal
/// instead of polling for ever.
pub fn device_state(message: &str) -> &'static str {
    match message.trim().to_ascii_lowercase().as_str() {
        "authorization_pending" => "pending",
        "slow_down" => "slow_down",
        "expired_token" | "incorrect_device_code" => "expired",
        "access_denied" => "denied",
        _ => "",
    }
}

/// The `/oauth2/device` answer as the page needs it, plus the `device_code` the
/// shell keeps. Pure, so the shape Twitch publishes is pinned without a
/// network — and a code is REQUIRED: polling with an empty one is a request
/// that can only fail.
pub fn parse_device_start(
    body: &serde_json::Value,
) -> Result<(TwitchDeviceStart, String), String> {
    let device_code = text_at(body, &["device_code"])
        .ok_or_else(|| "Twitch answered the authorization request without a device code".to_string())?
        .to_string();
    let user_code = text_at(body, &["user_code"])
        .ok_or_else(|| "Twitch answered the authorization request without a code to type".to_string())?
        .to_string();
    let verification_uri = text_at(body, &["verification_uri"])
        .unwrap_or("https://www.twitch.tv/activate")
        .to_string();
    let expires_in = body
        .get("expires_in")
        .and_then(|value| value.as_i64())
        .filter(|seconds| *seconds > 0)
        .unwrap_or(1800);
    let interval = body
        .get("interval")
        .and_then(|value| value.as_i64())
        .filter(|seconds| *seconds > 0)
        .unwrap_or(DEFAULT_DEVICE_INTERVAL);
    Ok((
        TwitchDeviceStart {
            user_code,
            verification_uri,
            expires_in,
            interval,
        },
        device_code,
    ))
}

/// Ask Twitch for a code to show. Needs nothing but the client id, which is
/// exactly the point: a Public app has nothing else.
pub async fn device_begin(store: &Store) -> Result<TwitchDeviceStart, String> {
    let client_id = client_id(store).ok_or_else(|| {
        "Save the Twitch client id first — it is the whole credential a Public app has, and it is what Twitch's \
         device flow is asked with."
            .to_string()
    })?;
    let response = reqwest::Client::new()
        .post(DEVICE_URL)
        .header("Accept", "application/json")
        .timeout(TIMEOUT)
        .form(&[("client_id", client_id.as_str()), ("scopes", "")])
        .send()
        .await
        .map_err(|error| format!("Twitch did not answer the authorization request: {error}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let payload: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let message = payload
            .get("message")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        return Err(api_error(status.as_u16(), &message));
    }
    let (start, device_code) = parse_device_start(&payload)?;
    let expires_at_ms = now_ms() + start.expires_in * 1000;
    let interval_secs = start.interval;
    *pending_device()
        .lock()
        .map_err(|_| "the Twitch authorization state could not be held".to_string())? =
        Some(PendingDevice {
            device_code,
            client_id,
            expires_at_ms,
            interval_secs,
        });
    Ok(start)
}

/// Has that code been approved? One poll per interval, from the page.
///
/// The token is kept the moment Twitch answers with one, so a press that
/// happens to arrive between two polls still ends with a working box; the
/// pending record is dropped then (and on expiry or refusal), so a page that
/// stops polling cannot leave a code waiting for ever.
pub async fn device_poll(store: &Store, app_data: &Path) -> Result<TwitchDevicePoll, String> {
    let pending = pending_device().lock().ok().and_then(|guard| guard.clone());
    let Some(pending) = pending else {
        return Err(
            "No Twitch authorization is waiting — press Authorize on the Twitch page for a fresh code."
                .to_string(),
        );
    };
    if now_ms() >= pending.expires_at_ms {
        clear_pending();
        return Ok(TwitchDevicePoll {
            state: "expired".to_string(),
            note: Some(
                "That code expired before it was approved — press Authorize for a fresh one.".to_string(),
            ),
            status: status(store, app_data),
        });
    }
    let response = reqwest::Client::new()
        .post(TOKEN_URL)
        .header("Accept", "application/json")
        .timeout(TIMEOUT)
        .form(&[
            ("client_id", pending.client_id.as_str()),
            ("scopes", ""),
            ("device_code", pending.device_code.as_str()),
            ("grant_type", DEVICE_GRANT),
        ])
        .send()
        .await
        .map_err(|error| format!("Twitch did not answer the authorization check: {error}"))?;
    let status_code = response.status();
    let text = response.text().await.unwrap_or_default();
    let payload: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if status_code.is_success() {
        let mut token = token_record(&payload, now_ms())?;
        token.client_id = Some(pending.client_id.clone());
        if !write_token(app_data, &token) {
            return Err(
                "Twitch authorized this app, but the token could not be written to the app data directory"
                    .to_string(),
            );
        }
        clear_pending();
        return Ok(TwitchDevicePoll {
            state: "authorized".to_string(),
            note: Some(
                "Twitch authorized this app — searching works now, and the shell renews the token on its own."
                    .to_string(),
            ),
            status: status(store, app_data),
        });
    }
    let message = payload
        .get("message")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    match device_state(&message) {
        "pending" => Ok(TwitchDevicePoll {
            state: "pending".to_string(),
            note: None,
            status: status(store, app_data),
        }),
        // Twitch asked for a wider interval: keep waiting, but say so, and slow
        // the cadence this page uses for the rest of the attempt.
        "slow_down" => {
            if let Ok(mut guard) = pending_device().lock() {
                if let Some(current) = guard.as_mut() {
                    current.interval_secs = (current.interval_secs + 2).min(30);
                }
            }
            Ok(TwitchDevicePoll {
                state: "slow_down".to_string(),
                note: Some("Twitch asked the shell to check less often — still waiting for the code.".to_string()),
                status: status(store, app_data),
            })
        }
        "expired" => {
            clear_pending();
            Ok(TwitchDevicePoll {
                state: "expired".to_string(),
                note: Some(
                    "That code expired before it was approved — press Authorize for a fresh one.".to_string(),
                ),
                status: status(store, app_data),
            })
        }
        "denied" => {
            clear_pending();
            Ok(TwitchDevicePoll {
                state: "denied".to_string(),
                note: Some("Twitch declined the authorization — press Authorize to try again.".to_string()),
                status: status(store, app_data),
            })
        }
        _ => Err(api_error(status_code.as_u16(), &message)),
    }
}

/// Forget the token, and nothing else: the client id (and a Confidential app's
/// secret) stay saved, so signing out of a Public app is one press rather than
/// re-typing the app's identity.
pub fn sign_out(app_data: &Path) -> Result<bool, String> {
    clear_pending();
    forget_token(app_data);
    Ok(true)
}

/// What the shell knows, WITHOUT spending a call: a cached token's expiry is
/// enough to answer, so opening the page costs nothing and a box with no
/// credential still learns why.
pub fn status(store: &Store, app_data: &Path) -> TwitchStatus {
    let has_id = configured(store);
    let can_mint = has_secret(store);
    let token = read_token(app_data, now_ms());
    let connected = token.is_some();
    // A Public app: Twitch gives it no secret, so the id alone can only be
    // turned into a token by a person typing one code somewhere once.
    let needs_authorization = has_id && !can_mint && !connected;
    let note = if !has_id {
        Some(
            "Twitch is not configured yet. Paste the client id from the Twitch developer console (Applications → \
             your app → Manage). A Public app needs nothing else: Twitch gives it a code to type on \
             twitch.tv/activate. A Confidential app also has a secret, which makes the app token need no sign-in at \
             all."
                .to_string(),
        )
    } else if needs_authorization {
        Some(
            "The client id is saved. A Public app authorizes with Twitch's device code flow: press Authorize, then \
             type the code on twitch.tv/activate — no secret, no password and no account details are shared."
                .to_string(),
        )
    } else if !connected {
        Some(
            "The client pair is saved; the first search mints the app access token (no account is involved)."
                .to_string(),
        )
    } else {
        None
    };
    TwitchStatus {
        configured: has_id,
        can_mint,
        needs_authorization,
        connected,
        expires_at_ms: token.map(|token| token.expires_at_ms),
        search_note: SEARCH_NOTE.to_string(),
        note,
    }
}

fn clamp_first(first: Option<u32>) -> u32 {
    first.unwrap_or(DEFAULT_RESULTS).clamp(1, MAX_RESULTS)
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

/// Twitch's refusal as a sentence. Pure, so the four a person actually meets
/// are pinned without a network.
pub fn api_error(status: u16, message: &str) -> String {
    let detail = if message.trim().is_empty() {
        String::new()
    } else {
        format!(": {}", message.trim())
    };
    match status {
        400 => format!("Twitch refused that request{detail}"),
        401 => format!(
            "Twitch refused the token — save the client id again, or press Authorize on the Twitch page, to mint a \
             fresh one{detail}"
        ),
        403 => format!(
            "this app is not allowed to read that — check the client id belongs to this app (and, for a Confidential \
             app, that the secret is the same app's){detail}"
        ),
        404 => format!("Twitch does not have that{detail}"),
        429 => format!(
            "Twitch is rate-limiting this app right now (it allows a fixed number of calls a minute) — try again \
             shortly{detail}"
        ),
        _ => format!("Twitch answered {status}{detail}"),
    }
}

/// One Helix GET with both headers Twitch requires: `Client-Id` and the bearer
/// token.
///
/// The refusal comes back as `(status, message)` so the caller can tell a 401
/// (which drops the cached token) from everything else WITHOUT matching on an
/// error sentence. `status` 0 is "the request never got an answer".
async fn helix_get(
    client_id: &str,
    token: &str,
    url: String,
) -> Result<serde_json::Value, (u16, String)> {
    let response = reqwest::Client::new()
        .get(&url)
        .header("Accept", "application/json")
        .header("Client-Id", client_id)
        .header("Authorization", format!("Bearer {token}"))
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|error| (0, format!("Twitch did not answer: {error}")))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    let payload: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if status.is_success() {
        return Ok(payload);
    }
    let message = payload
        .get("message")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    Err((status.as_u16(), message))
}

/// A Helix GET as the app makes it: mint (or reuse) the token, send it with the
/// id it was minted for, and drop the cached token when Twitch rejects it — so
/// the next call re-mints instead of replaying a dead credential.
async fn get(store: &Store, app_data: &Path, url: String) -> Result<serde_json::Value, String> {
    let token = access_token(store, app_data).await?;
    // The id is taken from the SAME source the token was minted with: a header
    // naming another client is a 401 from Twitch even when the token is good.
    let client_id = client_id(store).ok_or_else(|| "No Twitch client yet.".to_string())?;
    match helix_get(&client_id, &token, url).await {
        Ok(payload) => Ok(payload),
        Err((0, message)) => Err(message),
        Err((status, message)) => {
            if status == 401 {
                forget_token(app_data);
            }
            Err(api_error(status, &message))
        }
    }
}

fn text_at<'a>(value: &'a serde_json::Value, path: &[&str]) -> Option<&'a str> {
    let mut current = Some(value);
    for key in path {
        current = current.and_then(|cursor| cursor.get(*key));
    }
    current
        .and_then(|value| value.as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// Twitch's thumbnails carry `%{width}x%{height}` placeholders; an untouched
/// one is a broken image. Pure, so the substitution is pinned.
pub fn thumbnail_url(raw: &str, width: u32, height: u32) -> String {
    raw.replace("%{width}", &width.to_string())
        .replace("%{height}", &height.to_string())
}

/// `3h8m33s` → seconds. Twitch's own duration format, and the only place it is
/// parsed: a page that re-parsed it would be a second opinion about a number
/// the shell already knows.
pub fn parse_duration(raw: &str) -> Option<u64> {
    let mut total: u64 = 0;
    let mut digits = String::new();
    let mut any = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_digit() {
            digits.push(ch);
            continue;
        }
        let value: u64 = digits.parse().ok()?;
        digits.clear();
        let mult = match ch.to_ascii_lowercase() {
            'h' => 3600,
            'm' => 60,
            's' => 1,
            _ => return None,
        };
        total = total.saturating_add(value.saturating_mul(mult));
        any = true;
    }
    // A trailing bare number ("12") is not Twitch's shape and is not guessed at.
    if !digits.is_empty() {
        return None;
    }
    any.then_some(total)
}

/// `search/channels` as the page draws it. The login lives at
/// `broadcaster_login` in current answers and at `user_login` in older ones, so
/// both are read — a row with no login cannot open that channel's videos.
pub fn parse_channels(body: &serde_json::Value) -> Vec<TwitchChannel> {
    body.get("data")
        .and_then(|items| items.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = text_at(item, &["id"])?.to_string();
                    let login = text_at(item, &["broadcaster_login"])
                        .or_else(|| text_at(item, &["user_login"]))
                        .unwrap_or_default()
                        .to_string();
                    Some(TwitchChannel {
                        id,
                        login,
                        display_name: text_at(item, &["display_name"])
                            .unwrap_or("unnamed channel")
                            .to_string(),
                        game_name: text_at(item, &["game_name"]).unwrap_or_default().to_string(),
                        title: text_at(item, &["title"]).unwrap_or_default().to_string(),
                        thumbnail_url: text_at(item, &["thumbnail_url"])
                            .map(|url| thumbnail_url(url, 320, 180)),
                        is_live: item
                            .get("is_live")
                            .and_then(|value| value.as_bool())
                            .unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `search/categories` as the page draws it.
pub fn parse_categories(body: &serde_json::Value) -> Vec<TwitchCategory> {
    body.get("data")
        .and_then(|items| items.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = text_at(item, &["id"])?.to_string();
                    Some(TwitchCategory {
                        id,
                        name: text_at(item, &["name"]).unwrap_or("unnamed category").to_string(),
                        box_art_url: text_at(item, &["box_art_url"])
                            .map(|url| thumbnail_url(url, 285, 380)),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `/games` as the page draws it: `?id=` and `?name=` answer the same shape, so
/// one parser serves both and the top-games list beside them.
pub fn parse_games(body: &serde_json::Value) -> Vec<TwitchGame> {
    body.get("data")
        .and_then(|items| items.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = text_at(item, &["id"])?.to_string();
                    Some(TwitchGame {
                        id,
                        name: text_at(item, &["name"]).unwrap_or("unnamed game").to_string(),
                        box_art_url: text_at(item, &["box_art_url"])
                            .map(|url| thumbnail_url(url, 285, 380)),
                        igdb_id: text_at(item, &["igdb_id"]).map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `/streams` as the page draws it: the channels that are on air now.
pub fn parse_streams(body: &serde_json::Value) -> Vec<TwitchStream> {
    body.get("data")
        .and_then(|items| items.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = text_at(item, &["id"])?.to_string();
                    Some(TwitchStream {
                        id,
                        user_id: text_at(item, &["user_id"]).unwrap_or_default().to_string(),
                        user_login: text_at(item, &["user_login"])
                            .unwrap_or_default()
                            .to_string(),
                        user_name: text_at(item, &["user_name"])
                            .unwrap_or("unnamed channel")
                            .to_string(),
                        game_id: text_at(item, &["game_id"]).unwrap_or_default().to_string(),
                        game_name: text_at(item, &["game_name"]).unwrap_or_default().to_string(),
                        title: text_at(item, &["title"]).unwrap_or_default().to_string(),
                        viewer_count: item
                            .get("viewer_count")
                            .and_then(|value| value.as_u64())
                            .unwrap_or(0),
                        started_at: text_at(item, &["started_at"]).map(str::to_string),
                        thumbnail_url: text_at(item, &["thumbnail_url"])
                            .map(|url| thumbnail_url(url, 320, 180)),
                        language: text_at(item, &["language"]).map(str::to_string),
                        is_mature: item
                            .get("is_mature")
                            .and_then(|value| value.as_bool())
                            .unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `/videos` as the page draws it, plus the cursor for the next page.
pub fn parse_videos(body: &serde_json::Value) -> TwitchVideoPage {
    let videos = body
        .get("data")
        .and_then(|items| items.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = text_at(item, &["id"])?.to_string();
                    Some(TwitchVideo {
                        title: text_at(item, &["title"]).unwrap_or("Untitled").to_string(),
                        channel: text_at(item, &["user_name"]).unwrap_or_default().to_string(),
                        channel_login: text_at(item, &["user_login"])
                            .unwrap_or_default()
                            .to_string(),
                        url: text_at(item, &["url"]).unwrap_or_default().to_string(),
                        thumbnail_url: text_at(item, &["thumbnail_url"])
                            .map(|url| thumbnail_url(url, 320, 180)),
                        published_at: text_at(item, &["published_at"])
                            .or_else(|| text_at(item, &["created_at"]))
                            .map(str::to_string),
                        duration_seconds: text_at(item, &["duration"])
                            .and_then(parse_duration)
                            .unwrap_or(0),
                        view_count: item
                            .get("view_count")
                            .and_then(|value| value.as_u64())
                            .unwrap_or(0),
                        kind: text_at(item, &["type"]).unwrap_or("archive").to_string(),
                        viewable: text_at(item, &["viewable"]).unwrap_or("public").to_string(),
                        language: text_at(item, &["language"]).map(str::to_string),
                        id,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let cursor = text_at(body, &["pagination", "cursor"]).map(str::to_string);
    TwitchVideoPage {
        videos,
        streams: Vec::new(),
        cursor,
        game: None,
    }
}

/// Channels whose name or title matches the words. Helix has no video-title
/// search, which is why this is one of the two entry points.
pub async fn search_channels(
    store: &Store,
    app_data: &Path,
    query: &str,
    first: Option<u32>,
) -> Result<Vec<TwitchChannel>, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("Type what to look for — a channel or a game.".to_string());
    }
    let first = clamp_first(first);
    let key = format!("channels:{query}:{first}");
    let now = now_ms();
    if let Some(hit) = cache_get(channel_cache(), &key, now, CACHE_TTL_MS) {
        return Ok(hit);
    }
    let url = format!(
        "{HELIX}/search/channels?query={}&first={first}&live_only=false",
        urlencode(query)
    );
    let body = get(store, app_data, url).await?;
    let parsed = parse_channels(&body);
    cache_put(channel_cache(), key, parsed.clone(), now_ms());
    Ok(parsed)
}

/// Games/categories matching the words — the other searchable noun.
pub async fn search_categories(
    store: &Store,
    app_data: &Path,
    query: &str,
    first: Option<u32>,
) -> Result<Vec<TwitchCategory>, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("Type what to look for — a channel or a game.".to_string());
    }
    let first = clamp_first(first);
    let key = format!("categories:{query}:{first}");
    let now = now_ms();
    if let Some(hit) = cache_get(category_cache(), &key, now, CACHE_TTL_MS) {
        return Ok(hit);
    }
    let url = format!(
        "{HELIX}/search/categories?query={}&first={first}",
        urlencode(query)
    );
    let body = get(store, app_data, url).await?;
    let parsed = parse_categories(&body);
    cache_put(category_cache(), key, parsed.clone(), now_ms());
    Ok(parsed)
}

/// One channel's or one category's videos, newest first.
///
/// Exactly ONE of `user_id`/`game_id` is required: `/videos` with neither lists
/// the whole of Twitch by view count, which is not a question this page asks.
pub async fn videos(
    store: &Store,
    app_data: &Path,
    user_id: Option<&str>,
    game_id: Option<&str>,
    first: Option<u32>,
    cursor: Option<&str>,
) -> Result<TwitchVideoPage, String> {
    let user_id = user_id.map(str::trim).filter(|value| !value.is_empty());
    let game_id = game_id.map(str::trim).filter(|value| !value.is_empty());
    let filter = match (user_id, game_id) {
        (Some(id), None) => format!("user_id={}", urlencode(id)),
        (None, Some(id)) => format!("game_id={}", urlencode(id)),
        _ => {
            return Err(
                "Pick a channel or a category first — Twitch's video list is per channel or per game."
                    .to_string(),
            )
        }
    };
    let first = clamp_first(first);
    let cursor = cursor.map(str::trim).filter(|value| !value.is_empty());
    // The whole answer is cached — videos, live strip and game card — so a
    // second press on the same channel costs no call at all.
    let key = format!("videos:{user_id:?}:{game_id:?}:{first}:{cursor:?}");
    let now = now_ms();
    if let Some(hit) = cache_get(page_cache(), &key, now, CACHE_TTL_MS) {
        return Ok(hit);
    }
    let mut url = format!("{HELIX}/videos?{filter}&first={first}&type=all&sort=time");
    if let Some(cursor) = cursor {
        url.push_str(&format!("&after={}", urlencode(cursor)));
    }
    let body = get(store, app_data, url).await?;
    let mut page = parse_videos(&body);
    // The game card rides the SAME press: one extra read, and a refusal there
    // costs the card rather than the videos the person asked for.
    if let Some(id) = game_id {
        if let Ok(found) = games(store, app_data, &[id.to_string()], &[]).await {
            page.game = found.into_iter().next();
        }
    }
    // Live channels ride the same press, for the same reason the game card
    // does: one extra read, and a refusal costs the strip rather than the
    // videos a person asked for.
    if let Ok(live) = streams(store, app_data, user_id, game_id, None).await {
        page.streams = live;
    }
    cache_put(page_cache(), key, page.clone(), now_ms());
    Ok(page)
}

/// The channels that are live on one channel or in one category —
/// `/helix/streams`.
///
/// It takes the same filter as `/videos` (exactly one of user/game) and answers
/// only LIVE channels by definition, so there is no "live only" flag to ask
/// for. This is the half a VOD list can never show: a channel that is on air
/// right now may have published nothing yet.
pub async fn streams(
    store: &Store,
    app_data: &Path,
    user_id: Option<&str>,
    game_id: Option<&str>,
    first: Option<u32>,
) -> Result<Vec<TwitchStream>, String> {
    let user_id = user_id.map(str::trim).filter(|value| !value.is_empty());
    let game_id = game_id.map(str::trim).filter(|value| !value.is_empty());
    let filter = match (user_id, game_id) {
        (Some(id), None) => format!("user_id={}", urlencode(id)),
        (None, Some(id)) => format!("game_id={}", urlencode(id)),
        _ => return Err("Twitch's live list is per channel or per game.".to_string()),
    };
    let url = format!("{HELIX}/streams?{filter}&first={}", clamp_first(first));
    let body = get(store, app_data, url).await?;
    Ok(parse_streams(&body))
}

/// The biggest live channel in a game's category.
///
/// `games` resolves the name (Twitch renames categories, so the id is the
/// identity), `streams` answers that category by viewers, and the first row is
/// the channel a person would actually be sent to. A Steam library row links
/// to it, which is why this takes a NAME: that is what a store answer carries.
pub async fn top_stream(
    store: &Store,
    app_data: &Path,
    game: &str,
) -> Result<TwitchStream, String> {
    let name = game.trim();
    if name.is_empty() {
        return Err("Twitch needs a game name — a Steam library row carries one.".to_string());
    }
    let found = games(store, app_data, &[], &[name.to_string()]).await?;
    let Some(card) = found.into_iter().next() else {
        return Err(format!("Twitch has no category called “{name}”."));
    };
    let mut live = streams(store, app_data, None, Some(&card.id), Some(1)).await?;
    match live.pop() {
        Some(stream) => Ok(stream),
        None => Err(format!(
            "Nobody is streaming {} on Twitch right now.",
            card.name
        )),
    }
}

/// `/helix/games`: the game records behind category ids or exact names.
///
/// At least one of the two is required, and Twitch takes up to 100 of each —
/// more is refused here rather than half-answered. One parser serves this and
/// `top_games`, because the payload is the same shape.
pub async fn games(
    store: &Store,
    app_data: &Path,
    ids: &[String],
    names: &[String],
) -> Result<Vec<TwitchGame>, String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).map(str::trim).filter(|v| !v.is_empty()).collect();
    let names: Vec<&str> = names
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .collect();
    if ids.is_empty() && names.is_empty() {
        return Err("Twitch needs a game id or a game name — neither was given.".to_string());
    }
    if ids.len() > 100 || names.len() > 100 {
        return Err("Twitch takes at most 100 game ids or names in one call.".to_string());
    }
    let mut query = String::new();
    for id in &ids {
        query.push_str(&format!("&id={}", urlencode(id)));
    }
    for name in &names {
        query.push_str(&format!("&name={}", urlencode(name)));
    }
    let body = get(store, app_data, format!("{HELIX}/games?{query}")).await?;
    Ok(parse_games(&body))
}

/// `/helix/games/top`: what Twitch is being watched most right now. One read,
/// and it gives the page something to press before anything is typed.
pub async fn top_games(
    store: &Store,
    app_data: &Path,
    first: Option<u32>,
) -> Result<Vec<TwitchGame>, String> {
    let first = clamp_first(first);
    let key = format!("top:{first}");
    let now = now_ms();
    if let Some(hit) = cache_get(game_cache(), &key, now, CACHE_TTL_MS) {
        return Ok(hit);
    }
    let url = format!("{HELIX}/games/top?first={first}");
    let body = get(store, app_data, url).await?;
    let parsed = parse_games(&body);
    cache_put(game_cache(), key, parsed.clone(), now_ms());
    Ok(parsed)
}

// ---------------------------------------------------------------------------
// Followed channels: a local row per profile, and who is live right now
// ---------------------------------------------------------------------------

fn follow_from_row(row: TwitchFollowRow) -> TwitchFollow {
    TwitchFollow {
        channel_id: row.channel_id,
        login: row.login,
        display_name: row.display_name,
        thumbnail_url: row.thumbnail_url,
        added_ms: row.added_ms,
        live: false,
        viewers: 0,
        stream_title: None,
        game_name: None,
    }
}

/// The channels this profile follows, with no network read at all. The page
/// draws this while the live read is still landing, so a follow never waits on
/// Twitch to appear.
pub fn follows(store: &Store, profile_id: i64) -> Result<Vec<TwitchFollow>, String> {
    Ok(store
        .twitch_follows(profile_id)?
        .into_iter()
        .map(follow_from_row)
        .collect())
}

/// Follow one channel. LOCAL, always: no client credential is needed, and
/// nothing is written to anybody's Twitch account.
pub fn follow(
    store: &Store,
    profile_id: i64,
    channel_id: &str,
    login: &str,
    display_name: &str,
    thumbnail_url: Option<&str>,
) -> Result<TwitchFollow, String> {
    let channel_id = channel_id.trim();
    let login = login.trim();
    if channel_id.is_empty() || login.is_empty() {
        return Err(
            "A Twitch follow needs the channel's id and login — search for the channel and press Follow, \
             which sends both"
                .to_string(),
        );
    }
    let display_name = display_name.trim();
    store.twitch_follow_save(profile_id, channel_id, login, display_name, thumbnail_url)?;
    store
        .twitch_follows(profile_id)?
        .into_iter()
        .find(|row| row.channel_id == channel_id)
        .map(follow_from_row)
        .ok_or_else(|| "the follow was written but could not be read back".to_string())
}

pub fn unfollow(store: &Store, profile_id: i64, channel_id: &str) -> Result<bool, String> {
    store.twitch_follow_remove(profile_id, channel_id.trim())
}

/// One `/helix/streams` read for many channels at once. Twitch takes up to 100
/// `user_id` filters, which is why a follow list is one call rather than one per
/// channel.
async fn streams_for_users(
    store: &Store,
    app_data: &Path,
    ids: &[String],
) -> Result<Vec<TwitchStream>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut url = format!("{HELIX}/streams?first=100");
    for id in ids.iter().take(MAX_RESULTS as usize) {
        url.push_str(&format!("&user_id={}", urlencode(id)));
    }
    let body = get(store, app_data, url).await?;
    Ok(parse_streams(&body))
}

/// The followed channels with who is on air right now.
///
/// A stream read that fails — no credential yet, a rate limit, a dead feed —
/// leaves every row followed-but-not-live rather than failing the list: the
/// follow is a local fact and must survive a network refusal. The answer is
/// cached for `LIVE_TTL_MS`, so the dashboard can read it on every open.
pub async fn follows_live(
    store: &Store,
    app_data: &Path,
    profile_id: i64,
) -> Result<Vec<TwitchFollow>, String> {
    let rows = store.twitch_follows(profile_id)?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<String> = rows.iter().map(|row| row.channel_id.clone()).collect();
    let key = format!("live:{}", ids.join(","));
    let now = now_ms();
    let live = match cache_get(live_cache(), &key, now, LIVE_TTL_MS) {
        Some(hit) => hit,
        None => {
            let found = streams_for_users(store, app_data, &ids)
                .await
                .unwrap_or_default();
            cache_put(live_cache(), key, found.clone(), now_ms());
            found
        }
    };
    Ok(rows
        .into_iter()
        .map(|row| {
            let mut follow = follow_from_row(row);
            if let Some(stream) = live.iter().find(|stream| stream.user_id == follow.channel_id) {
                follow.live = true;
                follow.viewers = stream.viewer_count;
                follow.stream_title = (!stream.title.is_empty()).then(|| stream.title.clone());
                follow.game_name = (!stream.game_name.is_empty()).then(|| stream.game_name.clone());
                if follow.thumbnail_url.is_none() {
                    follow.thumbnail_url = stream.thumbnail_url.clone();
                }
            }
            follow
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_deployment_pair_and_the_saved_pair_are_the_same_shape() {
        // Env wins, then the page's fields, and a half pair is not a pair.
        assert_eq!(
            credentials_from(
                Some(" env-id ".into()),
                Some("env-secret".into()),
                Some("pref-id".into()),
                Some("pref-secret".into())
            ),
            Some(("env-id".to_string(), "env-secret".to_string()))
        );
        assert_eq!(
            credentials_from(None, None, Some("pref-id".into()), Some("pref-secret".into())),
            Some(("pref-id".to_string(), "pref-secret".to_string()))
        );
        assert_eq!(credentials_from(None, None, Some("pref-id".into()), None), None);
        assert_eq!(
            credentials_from(Some("".into()), Some("  ".into()), None, None),
            None
        );
    }

    #[test]
    fn a_token_is_kept_with_an_absolute_expiry() {
        let now = 1_700_000_000_000;
        let record = token_record(
            &serde_json::json!({ "access_token": "abc", "expires_in": 5_011_271 }),
            now,
        )
        .unwrap();
        assert_eq!(record.access_token, "abc");
        assert_eq!(record.expires_at_ms, now + 5_011_271_000);
        // An app token has no refresh half; a device-flow answer does, and it
        // is what keeps a Public app's box working without a person.
        assert!(record.refresh_token.is_none());
        let user = token_record(
            &serde_json::json!({ "access_token": "u", "expires_in": 14_400, "refresh_token": "r" }),
            now,
        )
        .unwrap();
        assert_eq!(user.refresh_token.as_deref(), Some("r"));
        // A body with no lifetime is not a token that lives for ever.
        let bare = token_record(&serde_json::json!({ "access_token": "abc" }), now).unwrap();
        assert_eq!(bare.expires_at_ms, now);
        assert!(token_record(&serde_json::json!({ "expires_in": 5 }), now).is_err());
    }

    #[test]
    fn a_duration_is_read_in_seconds_and_never_guessed() {
        assert_eq!(parse_duration("3h8m33s"), Some(3 * 3600 + 8 * 60 + 33));
        assert_eq!(parse_duration("45m12s"), Some(45 * 60 + 12));
        assert_eq!(parse_duration("12s"), Some(12));
        assert_eq!(parse_duration("1h"), Some(3600));
        assert_eq!(parse_duration(""), None);
        assert_eq!(parse_duration("12"), None);
        assert_eq!(parse_duration("nope"), None);
    }

    #[test]
    fn a_thumbnail_placeholder_is_replaced_and_a_plain_url_is_left_alone() {
        assert_eq!(
            thumbnail_url("https://static-cdn.jtvnw.net/x%{width}x%{height}.jpg", 320, 180),
            "https://static-cdn.jtvnw.net/x320x180.jpg"
        );
        assert_eq!(
            thumbnail_url("https://static-cdn.jtvnw.net/plain.jpg", 320, 180),
            "https://static-cdn.jtvnw.net/plain.jpg"
        );
    }

    #[test]
    fn a_channel_answer_is_read_from_both_login_spellings() {
        let body = serde_json::json!({
            "data": [
                { "id": "1", "broadcaster_login": "shroud", "display_name": "shroud",
                  "game_name": "VALORANT", "title": "ranked", "is_live": true,
                  "thumbnail_url": "https://x/%{width}x%{height}.jpg" },
                { "id": "2", "user_login": "oldlogin", "display_name": "Old",
                  "is_live": false },
                { "id": "", "display_name": "no id" }
            ]
        });
        let channels = parse_channels(&body);
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].login, "shroud");
        assert_eq!(channels[0].display_name, "shroud");
        assert!(channels[0].is_live);
        assert_eq!(channels[0].thumbnail_url.as_deref(), Some("https://x/320x180.jpg"));
        assert_eq!(channels[1].login, "oldlogin");
        assert!(!channels[1].is_live);
    }

    #[test]
    fn a_video_answer_carries_its_duration_and_the_next_cursor() {
        let body = serde_json::json!({
            "data": [
                { "id": "v1", "user_name": "shroud", "user_login": "shroud",
                  "title": "a title", "url": "https://www.twitch.tv/videos/v1",
                  "published_at": "2026-11-19T10:00:00Z", "duration": "1h2m3s",
                  "view_count": 1200, "type": "highlight", "viewable": "public",
                  "thumbnail_url": "https://x/%{width}x%{height}.jpg" },
                { "id": "v2", "user_name": "shroud", "title": "not viewable",
                  "duration": "10m", "viewable": "sub-only" }
            ],
            "pagination": { "cursor": "eyJiIjpudWxsfQ" }
        });
        let page = parse_videos(&body);
        assert_eq!(page.videos.len(), 2);
        assert_eq!(page.videos[0].duration_seconds, 3723);
        assert_eq!(page.videos[0].kind, "highlight");
        assert_eq!(page.videos[0].view_count, 1200);
        assert_eq!(page.videos[1].duration_seconds, 600);
        assert_eq!(page.videos[1].viewable, "sub-only");
        assert_eq!(page.cursor.as_deref(), Some("eyJiIjpudWxsfQ"));
        // No cursor is the last page, not a broken answer.
        assert!(parse_videos(&serde_json::json!({ "data": [] })).cursor.is_none());
    }

    #[test]
    fn a_refusal_says_what_a_person_can_do_about_it() {
        assert!(api_error(401, "Invalid OAuth token").contains("press Authorize"));
        assert!(api_error(429, "").contains("rate-limiting"));
        assert!(api_error(403, "nope").contains("client id belongs to this app"));
        assert_eq!(api_error(500, ""), "Twitch answered 500");
    }

    /// A Public app has ONLY an id, and that is a complete client: asking for
    /// the secret a Public app cannot have is how a correctly registered app
    /// looked broken.
    #[test]
    fn an_id_alone_is_a_public_client_and_saves() {
        let dir = temp_dir("id-only");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        assert!(!configured(&store));
        assert!(set_client(&store, &dir, Some("abc".into()), None).unwrap());
        assert!(configured(&store));
        assert_eq!(client_id(&store).as_deref(), Some("abc"));
        assert!(!has_secret(&store));

        // A secret with no id has nothing to be sent to.
        assert!(set_client(&store, &dir, None, Some("secret".into())).is_err());
        assert!(configured(&store));

        // Clearing removes both, and the box is unconfigured again.
        assert!(!set_client(&store, &dir, None, None).unwrap());
        assert!(!configured(&store));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The sentence a Public app's box gets is the AUTHORIZE one, not the
    /// "mint a token" one a Confidential pair gets — they are different
    /// presses, and only one of them involves a person.
    #[test]
    fn a_public_box_with_no_token_asks_for_the_device_flow() {
        let dir = temp_dir("public-status");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        set_client(&store, &dir, Some("abc".into()), None).unwrap();
        let public = status(&store, &dir);
        assert!(public.configured);
        assert!(!public.can_mint);
        assert!(public.needs_authorization);
        assert!(public.note.unwrap_or_default().contains("Authorize"));

        // A Confidential pair needs no authorization: it mints.
        set_client(&store, &dir, Some("abc".into()), Some("secret".into())).unwrap();
        let confidential = status(&store, &dir);
        assert!(confidential.can_mint);
        assert!(!confidential.needs_authorization);
        assert!(confidential
            .note
            .unwrap_or_default()
            .contains("mints the app access token"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_device_answer_names_the_code_and_where_to_type_it() {
        let body = serde_json::json!({
            "device_code": "dev-secret", "user_code": "ABCD1234",
            "verification_uri": "https://www.twitch.tv/activate",
            "expires_in": 1800, "interval": 5
        });
        let (start, code) = parse_device_start(&body).unwrap();
        assert_eq!(code, "dev-secret");
        assert_eq!(start.user_code, "ABCD1234");
        assert_eq!(start.verification_uri, "https://www.twitch.tv/activate");
        assert_eq!(start.expires_in, 1800);
        assert_eq!(start.interval, 5);

        // A code to type is required; the device code itself never leaves the
        // shell, so an answer with only that is not usable.
        assert!(parse_device_start(&serde_json::json!({ "device_code": "x" })).is_err());
        assert!(parse_device_start(&serde_json::json!({ "user_code": "x" })).is_err());

        // Missing timing falls back to Twitch's own documented cadence rather
        // than polling with no bound at all.
        let (bare, _) = parse_device_start(&serde_json::json!({
            "device_code": "d", "user_code": "u"
        }))
        .unwrap();
        assert_eq!(bare.interval, DEFAULT_DEVICE_INTERVAL);
        assert_eq!(bare.verification_uri, "https://www.twitch.tv/activate");
        assert_eq!(bare.expires_in, 1800);
    }

    #[test]
    fn a_pending_device_poll_is_not_a_failure() {
        assert_eq!(device_state("authorization_pending"), "pending");
        assert_eq!(device_state(" Authorization_Pending "), "pending");
        assert_eq!(device_state("slow_down"), "slow_down");
        assert_eq!(device_state("expired_token"), "expired");
        assert_eq!(device_state("incorrect_device_code"), "expired");
        assert_eq!(device_state("access_denied"), "denied");
        assert_eq!(device_state("something else"), "");
    }

    #[test]
    fn a_game_answer_carries_its_box_art_and_igdb_id() {
        let body = serde_json::json!({
            "data": [
                { "id": "509658", "name": "Just Chatting",
                  "box_art_url": "https://x/%{width}x%{height}.jpg",
                  "igdb_id": "" },
                { "id": "33214", "name": "Fortnite",
                  "box_art_url": "https://y/%{width}x%{height}.jpg",
                  "igdb_id": "126459" },
                { "name": "no id" }
            ]
        });
        let games = parse_games(&body);
        assert_eq!(games.len(), 2);
        assert_eq!(games[0].name, "Just Chatting");
        assert_eq!(games[0].box_art_url.as_deref(), Some("https://x/285x380.jpg"));
        // An EMPTY igdb_id is absent, not a zero-length id to render.
        assert_eq!(games[0].igdb_id, None);
        assert_eq!(games[1].igdb_id.as_deref(), Some("126459"));
        // A page of videos with no game read still parses, with no card.
        assert!(parse_videos(&serde_json::json!({ "data": [] })).game.is_none());
    }

    #[test]
    fn a_stream_answer_names_the_channel_that_is_on_air() {
        let body = serde_json::json!({
            "data": [
                { "id": "s1", "user_id": "42", "user_login": "shroud", "user_name": "shroud",
                  "game_id": "516575", "game_name": "VALORANT", "title": "ranked",
                  "viewer_count": 12345, "started_at": "2026-11-20T09:00:00Z",
                  "thumbnail_url": "https://x/%{width}x%{height}.jpg", "language": "en",
                  "is_mature": false },
                { "id": "", "user_login": "no id" }
            ]
        });
        let streams = parse_streams(&body);
        assert_eq!(streams.len(), 1);
        assert_eq!(streams[0].user_login, "shroud");
        assert_eq!(streams[0].viewer_count, 12_345);
        assert_eq!(streams[0].game_name, "VALORANT");
        assert!(!streams[0].is_mature);
        assert_eq!(streams[0].thumbnail_url.as_deref(), Some("https://x/320x180.jpg"));
        // A listing starts with no live section, and an empty answer is empty.
        assert!(parse_videos(&serde_json::json!({ "data": [] })).streams.is_empty());
    }

    #[test]
    fn a_repeat_answer_is_served_from_memory_until_it_goes_stale() {
        static SLOT: OnceLock<Cache<Vec<TwitchChannel>>> = OnceLock::new();
        let now = 1_700_000_000_000;
        assert!(cache_get(&SLOT, "k", now, CACHE_TTL_MS).is_none());
        cache_put(&SLOT, "k".to_string(), vec![TwitchChannel::default()], now);
        assert_eq!(cache_get(&SLOT, "k", now + 1_000, CACHE_TTL_MS), Some(vec![TwitchChannel::default()]));
        // A second past the TTL is a miss, which is the renewal.
        assert!(cache_get(&SLOT, "k", now + CACHE_TTL_MS + 1, CACHE_TTL_MS).is_none());
        assert!(cache_fresh(now, now + 5, 10));
        assert!(!cache_fresh(now, now + 10, 10));
    }

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "thedorey-twitch-{label}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    /// A follow is a local row: written, read back, refreshed rather than
    /// duplicated, and dropped by an unfollow.
    #[test]
    fn a_channel_is_followed_once_and_unfollowed_again() {
        let dir = temp_dir("follows");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        assert!(follows(&store, 1).unwrap().is_empty());

        let first = follow(&store, 1, "42", "shroud", "shroud", None).unwrap();
        assert_eq!(first.channel_id, "42");
        assert_eq!(first.login, "shroud");
        assert!(!first.live);
        assert_eq!(follows(&store, 1).unwrap().len(), 1);

        // A second follow refreshes the copied name and keeps ONE row.
        let again = follow(&store, 1, "42", "shroud", "shroud (renamed)", None).unwrap();
        assert_eq!(again.display_name, "shroud (renamed)");
        assert_eq!(follows(&store, 1).unwrap().len(), 1);

        // Another profile's list is its own.
        assert!(follows(&store, 2).unwrap().is_empty());

        assert!(unfollow(&store, 1, "42").unwrap());
        assert!(follows(&store, 1).unwrap().is_empty());
        assert!(!unfollow(&store, 1, "42").unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// With nothing followed there is no stream read to make, so a headless box
    /// with no credential still answers an empty list instead of an error.
    #[test]
    fn an_empty_follow_list_asks_twitch_nothing() {
        let dir = temp_dir("empty-follows");
        let store = Store::open(&dir.join("thedorey.db")).unwrap();
        let rows = tauri::async_runtime::block_on(follows_live(&store, &dir, 1)).unwrap();
        assert!(rows.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The wire itself, on purpose and off by default — the bench has no Twitch
    /// credential, so what the fixture tests pin is the SHAPE Twitch publishes,
    /// never a real answer. It spends one token exchange and three reads:
    ///
    /// ```bash
    /// TWITCH_CLIENT_ID=… TWITCH_CLIENT_SECRET=… \
    ///   cargo test --lib twitch::tests::live_search_reads_public_data -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore]
    fn live_search_reads_public_data() {
        let id = std::env::var("TWITCH_CLIENT_ID").unwrap_or_default();
        let secret = std::env::var("TWITCH_CLIENT_SECRET").unwrap_or_default();
        if id.trim().is_empty() || secret.trim().is_empty() {
            println!("SKIPPED — set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET to walk the live API");
            return;
        }
        let id = id.trim().to_string();
        tauri::async_runtime::block_on(async {
            let token = mint_token(&id, secret.trim()).await.expect("token exchange");
            println!("token: {} day(s) left", (token.expires_at_ms - now_ms()) / 86_400_000);

            let channels = helix_get(
                &id,
                &token.access_token,
                format!("{HELIX}/search/channels?query=star&first=3&live_only=false"),
            )
            .await
            .expect("channel search");
            for channel in parse_channels(&channels) {
                println!("channel: {} ({})", channel.display_name, channel.login);
            }

            let games = helix_get(
                &id,
                &token.access_token,
                format!("{HELIX}/games/top?first=3"),
            )
            .await
            .expect("top games");
            let top = parse_games(&games);
            for game in &top {
                println!("game: {} (igdb {})", game.name, game.igdb_id.clone().unwrap_or_default());
            }

            let Some(game) = top.first() else {
                println!("no top games answered — nothing left to read");
                return;
            };
            let live = helix_get(
                &id,
                &token.access_token,
                format!("{HELIX}/streams?game_id={}&first=3", game.id),
            )
            .await
            .expect("streams");
            for stream in parse_streams(&live) {
                println!(
                    "stream: {} — {} ({} viewers)",
                    stream.user_name, stream.title, stream.viewer_count
                );
            }
            let videos = helix_get(
                &id,
                &token.access_token,
                format!("{HELIX}/videos?game_id={}&first=3&type=all&sort=time", game.id),
            )
            .await
            .expect("videos");
            for video in parse_videos(&videos).videos {
                println!(
                    "video: {} — {} ({}s, {} views)",
                    video.id, video.title, video.duration_seconds, video.view_count
                );
            }
        });
    }
}
