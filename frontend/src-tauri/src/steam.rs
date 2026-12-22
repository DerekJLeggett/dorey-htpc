// STEAM — the store page and the live player count behind a game on Twitch.
//
// Twitch names a game ("VALORANT", "Just Chatting") and knows nothing about it
// beyond a box art URL. Steam's own API can answer what that game IS: the store
// header, the price, the genres, the platforms, the page a person can open —
// and, with a key, how many people are playing it right now.
//
// Two credentials facts, and they are the reason this is a separate module:
//
//  * The STORE endpoints (`storesearch`, `appdetails`) need no key at all, so
//    the card works on a box that has never pasted one.
//  * The PLAYER COUNT is `ISteamUserStats/GetNumberOfCurrentPlayers`, which
//    wants a Steam Web API key. That key is the MACHINE's (like the Auto.dev
//    and vehicle-history ones): a pref with an env override, `steam_key_get`
//    answering configured/not and never the key, and the save refused to
//    anything but this host's own page at the gateway.
//
// Nothing here reads anybody's Steam account: no OpenID, no profile, no owned
// games. The key is the app's own and every answer is public.
//
// A name is resolved through the store's own search, and an all-digit query is
// taken as an app id — which is what makes the card cheap to ask for twice:
// the resolved store facts are cached for a day (a store page does not change
// between two presses) while the player count is read fresh every time.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};

use crate::store::{now_ms, Store};

pub const KEY_PREF: &str = "steam_api_key";
const KEY_ENV: &str = "STEAM_API_KEY";

const STORE_SEARCH: &str = "https://store.steampowered.com/api/storesearch/";
const APP_DETAILS: &str = "https://store.steampowered.com/api/appdetails";
const PLAYERS: &str =
    "https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/";

/// A store answer is stable for a day; a player count never is.
const CACHE_TTL_MS: i64 = 24 * 60 * 60 * 1000;

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// The key from the deployment env first, then the copy this machine saved.
pub fn key_from_env_or_pref(env: Option<String>, pref: Option<String>) -> Option<String> {
    clean(env).or_else(|| clean(pref))
}

pub fn key(store: &Store) -> Option<String> {
    key_from_env_or_pref(
        std::env::var(KEY_ENV).ok(),
        store.pref_get(KEY_PREF).ok().flatten(),
    )
}

/// Never the key itself — this answer crosses the LAN bridge.
pub fn configured(store: &Store) -> bool {
    key(store).is_some()
}

/// A Steam Web API key is 32 hex characters. Anything else is a paste accident
/// (a URL, a quote, a whole line from the browser) and is refused instead of
/// stored, because a malformed key makes every count answer 403 with no way to
/// tell a wrong key from a box that never had one.
pub fn valid_key(raw: &str) -> bool {
    let key = raw.trim();
    key.len() == 32 && key.chars().all(|c| c.is_ascii_hexdigit())
}

/// Save (or clear) the key. `None`/blank removes it rather than storing a blank.
pub fn set_key(store: &Store, key: Option<String>) -> Result<bool, String> {
    match clean(key) {
        Some(clean) => {
            if !valid_key(&clean) {
                return Err(
                    "A Steam Web API key is 32 letters and digits (steamcommunity.com/dev/apikey shows it). \
                     The value pasted here is not that shape, so nothing was stored."
                        .to_string(),
                );
            }
            store.pref_set(KEY_PREF, &clean)?;
            Ok(true)
        }
        None => {
            store.pref_set(KEY_PREF, "")?;
            Ok(false)
        }
    }
}

/// What the store page says about one app. This is the half that is cached.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SteamFacts {
    pub app_id: u64,
    pub name: String,
    pub store_url: String,
    pub header_url: Option<String>,
    pub short_description: Option<String>,
    pub genres: Vec<String>,
    /// `$19.99`, `Free`, or nothing for an unreleased game.
    pub price: Option<String>,
    pub release: Option<String>,
    pub platforms: Vec<String>,
}

/// The card `/twitch` draws under a game.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SteamGame {
    /// What was asked for, so the card can say which Twitch game it belongs to.
    pub query: String,
    pub app_id: Option<u64>,
    pub name: Option<String>,
    pub store_url: Option<String>,
    pub header_url: Option<String>,
    pub short_description: Option<String>,
    pub genres: Vec<String>,
    pub price: Option<String>,
    pub release: Option<String>,
    pub platforms: Vec<String>,
    /// Live players. `None` when no key is saved or the read failed — `note`
    /// says which, because those are different fixes.
    pub players_now: Option<u64>,
    pub note: Option<String>,
}

impl Default for SteamGame {
    fn default() -> Self {
        SteamGame {
            query: String::new(),
            app_id: None,
            name: None,
            store_url: None,
            header_url: None,
            short_description: None,
            genres: Vec::new(),
            price: None,
            release: None,
            platforms: Vec::new(),
            players_now: None,
            note: None,
        }
    }
}

impl SteamGame {
    fn from_facts(query: &str, facts: SteamFacts) -> SteamGame {
        SteamGame {
            query: query.to_string(),
            app_id: Some(facts.app_id),
            name: Some(facts.name),
            store_url: Some(facts.store_url),
            header_url: facts.header_url,
            short_description: facts.short_description,
            genres: facts.genres,
            price: facts.price,
            release: facts.release,
            platforms: facts.platforms,
            players_now: None,
            note: None,
        }
    }
}

/// A cached store card, keyed by the lowercased words that found it.
fn cache() -> &'static Mutex<HashMap<String, (i64, SteamGame)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (i64, SteamGame)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_fresh(at_ms: i64, now: i64) -> bool {
    now.saturating_sub(at_ms) < CACHE_TTL_MS
}

fn cached(lookup: &str) -> Option<SteamGame> {
    let now = now_ms();
    let guard = cache().lock().ok()?;
    let (at_ms, card) = guard.get(lookup)?;
    cache_fresh(*at_ms, now).then(|| card.clone())
}

fn remember(lookup: &str, card: &SteamGame) {
    if let Ok(mut guard) = cache().lock() {
        guard.insert(lookup.to_string(), (now_ms(), card.clone()));
    }
}

/// An all-digit query is an app id — the one spelling that needs no lookup.
fn app_id_from(query: &str) -> Option<u64> {
    let trimmed = query.trim();
    if trimmed.is_empty() || !trimmed.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    trimmed.parse::<u64>().ok().filter(|id| *id > 0)
}

fn platform_list(windows: Option<bool>, mac: Option<bool>, linux: Option<bool>) -> Vec<String> {
    let mut out = Vec::new();
    if windows == Some(true) {
        out.push("Windows".to_string());
    }
    if mac == Some(true) {
        out.push("macOS".to_string());
    }
    if linux == Some(true) {
        out.push("Linux".to_string());
    }
    out
}

/// The first store-search hit: Steam ranks them, and the first is the game a
/// person meant. Pure, so the wire shape is pinned without a network.
pub fn parse_search(body: &str) -> Option<(u64, String)> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let item = value.get("items")?.as_array()?.first()?;
    let id = item.get("id")?.as_u64()?;
    let name = item.get("name")?.as_str()?.trim().to_string();
    if id == 0 || name.is_empty() {
        return None;
    }
    Some((id, name))
}

fn text_field(data: &serde_json::Value, key: &str) -> Option<String> {
    data.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// One `appdetails` answer. `success: false` is an ANSWER (a DLC, a
/// region-blocked page, a delisted app), not a parse failure.
pub fn parse_details(body: &str, app_id: u64) -> Option<SteamFacts> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let entry = value.get(app_id.to_string())?;
    if entry.get("success").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let data = entry.get("data")?;
    let name = text_field(data, "name")?;
    let genres = data
        .get("genres")
        .and_then(|v| v.as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|row| text_field(row, "description"))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let price = data
        .get("price_overview")
        .and_then(|p| text_field(p, "final_formatted"))
        .or_else(|| {
            (data.get("is_free").and_then(|v| v.as_bool()) == Some(true))
                .then(|| "Free".to_string())
        });
    let release = data
        .get("release_date")
        .and_then(|r| text_field(r, "date"));
    let platforms = data.get("platforms");
    Some(SteamFacts {
        app_id,
        name,
        store_url: format!("https://store.steampowered.com/app/{app_id}/"),
        header_url: text_field(data, "header_image"),
        short_description: text_field(data, "short_description"),
        genres,
        price,
        release,
        platforms: platform_list(
            platforms.and_then(|p| p.get("windows")).and_then(|v| v.as_bool()),
            platforms.and_then(|p| p.get("mac")).and_then(|v| v.as_bool()),
            platforms.and_then(|p| p.get("linux")).and_then(|v| v.as_bool()),
        ),
    })
}

/// `{"response":{"player_count":123,"result":1}}`; `result != 1` is Steam
/// saying it has no stat for that app, which is not a number.
pub fn parse_players(body: &str) -> Option<u64> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let response = value.get("response")?;
    if response.get("result").and_then(|v| v.as_i64()) != Some(1) {
        return None;
    }
    response.get("player_count").and_then(|v| v.as_u64())
}

async fn http_get(url: reqwest::Url) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.without_url().to_string())?;
    let response = client
        .get(url)
        .header("User-Agent", "thedorey/steam")
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Steam answered {status}"));
    }
    response.text().await.map_err(|e| e.without_url().to_string())
}

async fn search_app(query: &str) -> Result<Option<(u64, String)>, String> {
    let mut url = reqwest::Url::parse(STORE_SEARCH).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("term", query)
        .append_pair("l", "en")
        .append_pair("cc", "us");
    let body = http_get(url).await?;
    Ok(parse_search(&body))
}

async fn app_facts(app_id: u64) -> Result<SteamFacts, String> {
    let mut url = reqwest::Url::parse(APP_DETAILS).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("appids", &app_id.to_string())
        .append_pair("l", "en")
        .append_pair("cc", "us");
    let body = http_get(url).await?;
    parse_details(&body, app_id)
        .ok_or_else(|| format!("Steam has no store page for app {app_id}."))
}

/// Fill in the live count, or say why it is missing. Never cached: a count is
/// the one number on this card that is about THIS minute.
async fn with_players(store: &Store, mut card: SteamGame) -> SteamGame {
    card.players_now = None;
    card.note = None;
    let Some(key) = key(store) else {
        card.note = Some(
            "Live player counts need a Steam Web API key — steamcommunity.com/dev/apikey."
                .to_string(),
        );
        return card;
    };
    let Some(app_id) = card.app_id else {
        return card;
    };
    let Ok(mut url) = reqwest::Url::parse(PLAYERS) else {
        card.note = Some("Steam's player-count address could not be built.".to_string());
        return card;
    };
    url.query_pairs_mut()
        .append_pair("appid", &app_id.to_string())
        .append_pair("key", &key);
    match http_get(url).await {
        Ok(body) => match parse_players(&body) {
            Some(count) => card.players_now = Some(count),
            None => {
                card.note = Some("Steam answered the player count with no number for this app.".to_string());
            }
        },
        // `http_get` strips the URL from its errors on purpose: this one
        // carries the key.
        Err(why) => card.note = Some(format!("Steam did not answer the player count: {why}")),
    }
    card
}

/// The Steam card for a Twitch game, by name or by app id.
pub async fn game(store: &Store, query: &str) -> Result<SteamGame, String> {
    let asked = query.trim();
    if asked.is_empty() {
        return Err(
            "Steam needs a game name — open a category on Twitch and its card follows it."
                .to_string(),
        );
    }
    let lookup = asked.to_lowercase();
    if let Some(card) = cached(&lookup) {
        return Ok(with_players(store, card).await);
    }
    let (app_id, resolved) = match app_id_from(asked) {
        Some(id) => (id, asked.to_string()),
        None => match search_app(asked).await? {
            Some(hit) => hit,
            None => {
                return Err(format!(
                    "Steam lists no game called “{asked}” — not every Twitch category is a game."
                ))
            }
        },
    };
    let facts = app_facts(app_id).await?;
    let card = SteamGame::from_facts(asked, facts);
    remember(&lookup, &card);
    Ok(with_players(store, card).await)
}

// ---- The person's own library, and a game's news -------------------------
//
// `GetOwnedGames` is the one Steam read that is about a PERSON: it needs the
// machine's key AND the SteamID an OpenID sign-in stored. The artwork is the
// store's own header URL, so the grid draws from Steam's CDN and costs no
// second call; a game's news is public and needs neither credential.

const OWNED_GAMES: &str = "https://api.steampowered.com/IPlayerService/GetOwnedGames/v0001/";
const NEWS: &str = "https://api.steampowered.com/ISteamNews/GetNewsForApp/v0002/";
const ART: &str = "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps";

/// How many owned games one answer carries. A real library is a few hundred,
/// and the cap is on the ANSWER: past it the page would draw a grid nobody
/// scrolls, while Steam keeps sending the rest.
pub const LIBRARY_MAX: usize = 240;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SteamOwnedGame {
    pub app_id: u64,
    pub name: String,
    pub playtime_minutes: u64,
    /// Steam's own "last two weeks" figure, so the page can say what is being
    /// played now without a second call.
    pub playtime_two_weeks: u64,
    pub last_played_ms: Option<i64>,
    pub icon_url: Option<String>,
    /// The store header, built from the app id — the grid's artwork.
    pub header_url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SteamLibrary {
    pub signed_in: bool,
    pub steam_id: Option<String>,
    pub games: Vec<SteamOwnedGame>,
    pub total_minutes: u64,
    /// Why the list is empty when it is — a private profile is a Steam setting,
    /// not a failed read.
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SteamNewsItem {
    pub title: String,
    pub url: String,
    pub author: String,
    /// The announcement's text, with Steam's BBCode removed and clipped — a
    /// page draws a paragraph, not a feed body.
    pub contents: String,
    pub date_ms: Option<i64>,
    pub feed: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SteamNews {
    pub app_id: u64,
    pub items: Vec<SteamNewsItem>,
    pub note: Option<String>,
}

fn store_art(app_id: u64) -> Option<String> {
    (app_id > 0).then(|| format!("{ART}/{app_id}/header.jpg"))
}

/// A header URL that answers 404 is a removed app (for example a delisted beta):
/// the grid would draw a broken image and the browser would log a failed
/// request. Check each header with HEAD and remember the verdict for a week,
/// so the page never asks for a dead image again. `None` means the check could
/// not tell (offline, timeout, 5xx), and the game keeps its header.
const ART_CACHE_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const ART_HEAD_TIMEOUT_SECS: u64 = 8;
const ART_CHECK_CONCURRENCY: usize = 12;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtCheck {
    ok: bool,
    checked_ms: i64,
}

fn art_cache_file(app_data: &Path) -> PathBuf {
    app_data.join("steam-art-cache.json")
}

fn load_art_cache(app_data: &Path) -> HashMap<u64, ArtCheck> {
    std::fs::read(art_cache_file(app_data))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<HashMap<u64, ArtCheck>>(&bytes).ok())
        .unwrap_or_default()
}

fn save_art_cache(app_data: &Path, cache: &HashMap<u64, ArtCheck>) {
    if let Ok(bytes) = serde_json::to_vec(cache) {
        let _ = std::fs::write(art_cache_file(app_data), bytes);
    }
}

fn art_status(code: u16) -> Option<bool> {
    match code {
        200..=299 => Some(true),
        404 | 410 => Some(false),
        _ => None,
    }
}

async fn header_reachable(client: &reqwest::Client, url: &str) -> Option<bool> {
    let response = client
        .head(url)
        .header("User-Agent", "thedorey/steam")
        .send()
        .await
        .ok()?;
    art_status(response.status().as_u16())
}

/// Clear `header_url` for games whose header image is known to be gone.
fn apply_art_cache(games: &mut [SteamOwnedGame], cache: &HashMap<u64, ArtCheck>) {
    for game in games {
        if cache.get(&game.app_id).is_some_and(|entry| !entry.ok) {
            game.header_url = None;
        }
    }
}

async fn refresh_art(games: &mut [SteamOwnedGame], app_data: &Path) {
    let now = now_ms();
    let mut cache = load_art_cache(app_data);
    let stale: Vec<(u64, String)> = games
        .iter()
        .filter_map(|game| {
            let url = game.header_url.clone()?;
            let fresh = cache
                .get(&game.app_id)
                .is_some_and(|entry| now.saturating_sub(entry.checked_ms) < ART_CACHE_TTL_MS);
            (!fresh).then_some((game.app_id, url))
        })
        .collect();
    if !stale.is_empty() {
        if let Ok(client) = reqwest::Client::builder()
            .timeout(Duration::from_secs(ART_HEAD_TIMEOUT_SECS))
            .build()
        {
            let checks: Vec<(u64, Option<bool>)> = stream::iter(
                stale.into_iter().map(|(app_id, url)| {
                    let client = client.clone();
                    async move { (app_id, header_reachable(&client, &url).await) }
                }),
            )
            .buffer_unordered(ART_CHECK_CONCURRENCY)
            .collect()
            .await;
            let mut changed = false;
            for (app_id, verdict) in checks {
                if let Some(ok) = verdict {
                    cache.insert(app_id, ArtCheck { ok, checked_ms: now });
                    changed = true;
                }
            }
            if changed {
                save_art_cache(app_data, &cache);
            }
        }
    }
    apply_art_cache(games, &cache);
}

/// An `IPlayerService/GetOwnedGames` answer, most played first.
///
/// `None` means the answer carried no `games` list at all — which is what a
/// profile with private game details sends — and that is a different answer
/// from an empty library, so it is not turned into one.
pub fn parse_owned(body: &str) -> Option<Vec<SteamOwnedGame>> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let games = value.get("response")?.get("games")?.as_array()?;
    let mut rows: Vec<SteamOwnedGame> = games
        .iter()
        .map(|game| {
            let app_id = game.get("appid").and_then(|value| value.as_u64()).unwrap_or(0);
            let icon = game
                .get("img_icon_url")
                .and_then(|value| value.as_str())
                .filter(|hash| !hash.is_empty())
                .map(|hash| {
                    format!(
                        "https://media.steampowered.com/steamcommunity/public/images/apps/{app_id}/{hash}.jpg"
                    )
                });
            SteamOwnedGame {
                app_id,
                name: game
                    .get("name")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                playtime_minutes: game
                    .get("playtime_forever")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(0),
                playtime_two_weeks: game
                    .get("playtime_2weeks")
                    .and_then(|value| value.as_u64())
                    .unwrap_or(0),
                last_played_ms: game
                    .get("rtime_last_played")
                    .and_then(|value| value.as_i64())
                    .filter(|stamp| *stamp > 0)
                    .map(|stamp| stamp * 1000),
                icon_url: icon,
                header_url: store_art(app_id),
            }
        })
        .filter(|game| game.app_id > 0 && !game.name.is_empty())
        .collect();
    rows.sort_by(|a, b| {
        b.playtime_minutes
            .cmp(&a.playtime_minutes)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    rows.truncate(LIBRARY_MAX);
    Some(rows)
}

/// Steam announcements are written in BBCode. The bracketed tags are dropped
/// (their TEXT is kept) and the body flattened, because a page draws one
/// paragraph per item.
fn news_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0usize;
    for ch in raw.chars() {
        match ch {
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    let flat = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() > 400 {
        format!("{}…", flat.chars().take(400).collect::<String>())
    } else {
        flat
    }
}

pub fn parse_news(body: &str) -> Vec<SteamNewsItem> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(items) = value
        .get("appnews")
        .and_then(|app| app.get("newsitems"))
        .and_then(|items| items.as_array())
    else {
        return Vec::new();
    };
    let text = |item: &serde_json::Value, key: &str| {
        item.get(key)
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    items
        .iter()
        .filter_map(|item| {
            let title = text(item, "title");
            let url = text(item, "url");
            if title.is_empty() || url.is_empty() {
                return None;
            }
            Some(SteamNewsItem {
                title,
                url,
                author: text(item, "author"),
                contents: news_text(&text(item, "contents")),
                date_ms: item
                    .get("date")
                    .and_then(|value| value.as_i64())
                    .filter(|stamp| *stamp > 0)
                    .map(|stamp| stamp * 1000),
                feed: text(item, "feedlabel"),
            })
        })
        .collect()
}

/// The games the signed-in account owns.
///
/// The two credentials are checked separately because they are two different
/// fixes: no key is "paste one", no sign-in is "press Sign in with Steam".
pub async fn library(store: &Store, app_data: &Path) -> Result<SteamLibrary, String> {
    let Some(session) = read_session(app_data) else {
        return Err(
            "Sign in with Steam first: a library is the signed-in account's own, so the page has to know whose it is."
                .to_string(),
        );
    };
    let Some(key) = key(store) else {
        return Err(
            "A Steam library needs the machine's Web API key — paste one above or in About → Connection & Storage."
                .to_string(),
        );
    };
    let mut url = reqwest::Url::parse(OWNED_GAMES).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("key", &key)
        .append_pair("steamid", &session.steam_id)
        .append_pair("include_appinfo", "1")
        .append_pair("include_played_free_games", "1")
        .append_pair("format", "json");
    let body = http_get(url).await?;
    let mut games = parse_owned(&body).unwrap_or_default();
    refresh_art(&mut games, app_data).await;
    let total_minutes = games.iter().map(|game| game.playtime_minutes).sum();
    let note = if games.is_empty() {
        Some(
            "Steam sent no games for this account. A profile whose “Game details” are private shows none — that is a Steam privacy setting, not a failed read."
                .to_string(),
        )
    } else {
        None
    };
    Ok(SteamLibrary {
        signed_in: true,
        steam_id: Some(session.steam_id),
        games,
        total_minutes,
        note,
    })
}

/// One game's Steam announcements. Public: no key, no sign-in, no account.
pub async fn news(app_id: u64) -> Result<SteamNews, String> {
    if app_id == 0 {
        return Err(
            "Steam needs the app id a library row carries — a game's name alone is not enough here."
                .to_string(),
        );
    }
    let mut url = reqwest::Url::parse(NEWS).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        // SINGULAR: `ISteamNews/GetNewsForApp` takes `appid`, and `appids`
        // answers 400 Bad Request — the live probe caught exactly that.
        .append_pair("appid", &app_id.to_string())
        .append_pair("count", "5")
        .append_pair("maxlength", "600")
        .append_pair("format", "json");
    let body = http_get(url).await?;
    let items = parse_news(&body);
    let note = if items.is_empty() {
        Some("Steam carries no news for this game — many older titles have none.".to_string())
    } else {
        None
    };
    Ok(SteamNews {
        app_id,
        items,
        note,
    })
}

// ---- Steam OpenID ---------------------------------------------------------
//
// Identifying a PERSON is the other half of Steam's API, and it is a sign-in
// rather than a key: Steam runs an OpenID 2.0 provider, the browser visits
// steamcommunity.com/openid/login, Steam redirects back to a loopback listener
// on this host with an assertion, and this module verifies that assertion
// SERVER TO SERVER (`check_authentication`) before it stores anything. No
// secret, no app registration, no scope — the shape a kiosk can finish with a
// phone.
//
// What the sign-in buys is the SteamID64, which the machine's Web API key then
// reads a profile for (`ISteamUser/GetPlayerSummaries`): name, avatar, online
// state, the game being played. It is not a Twitch credential and it changes
// nothing about the app's data — a box that never signs in still gets every
// store card.

pub const DEFAULT_PORT: u16 = 8785;
const OPENID_ENDPOINT: &str = "https://steamcommunity.com/openid/login";
const SUMMARIES: &str = "https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/";
const WAIT: Duration = Duration::from_secs(240);

fn port() -> u16 {
    std::env::var("THEDOREY_STEAM_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_PORT)
}

fn session_file(app_data: &Path) -> PathBuf {
    app_data.join("steam-session.json")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SteamSession {
    pub steam_id: String,
    pub signed_in_ms: i64,
}

/// Who is signed in, and what the key could read about them. No token: OpenID
/// hands back an identity, and the key stays in this process.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SteamAccount {
    pub signed_in: bool,
    pub steam_id: Option<String>,
    pub persona_name: Option<String>,
    pub avatar_url: Option<String>,
    pub profile_url: Option<String>,
    /// `in game: Dota 2`, `online`, `offline`, `away` — the shell's words.
    pub presence: Option<String>,
    pub game_name: Option<String>,
    /// Why the profile is thin — usually the key is missing.
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteamBegin {
    pub url: String,
    pub redirect_uri: String,
}

fn urlencode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn urldecode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let pair = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                match u8::from_str_radix(pair, 16) {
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

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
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

/// The sign-in page. Pure, so the parameters the flow depends on are pinned
/// without a browser: `checkid_setup` is what shows the consent, and the
/// `identifier_select` pair is what lets Steam answer with the person's OWN id
/// instead of asking this app for one.
fn openid_url(redirect_uri: &str, state: &str) -> String {
    let return_to = format!("{redirect_uri}?state={}", urlencode(state));
    format!(
        "{OPENID_ENDPOINT}?openid.ns={}&openid.mode=checkid_setup&openid.return_to={}&openid.realm={}&openid.identity={}&openid.claimed_id={}",
        urlencode("http://specs.openid.net/auth/2.0"),
        urlencode(&return_to),
        urlencode(redirect_uri),
        urlencode("http://specs.openid.net/auth/2.0/identifier_select"),
        urlencode("http://specs.openid.net/auth/2.0/identifier_select"),
    )
}

fn parse_pairs(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .filter_map(|pair| pair.split_once('='))
        .map(|(key, value)| (urldecode(key), urldecode(value)))
        .collect()
}

fn pair_value(pairs: &[(String, String)], key: &str) -> Option<String> {
    pairs
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.clone())
}

/// Steam has served this endpoint over both schemes, so the issuer is compared
/// by host and path. What proves the answer is `check_authentication`, not the
/// scheme of a string in the redirect.
fn is_steam_endpoint(value: &str) -> bool {
    let trimmed = value.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"));
    matches!(rest, Some(rest) if rest.trim_end_matches('/') == "steamcommunity.com/openid/login")
}

fn steam_id_from_claimed(claimed: &str) -> Option<String> {
    let claimed = claimed.trim();
    let rest = claimed
        .strip_prefix("https://")
        .or_else(|| claimed.strip_prefix("http://"))?;
    let id = rest.strip_prefix("steamcommunity.com/openid/id/")?.trim();
    (id.len() == 17 && id.chars().all(|c| c.is_ascii_digit())).then(|| id.to_string())
}

/// The identity out of Steam's redirect. `mode=id_res` and Steam's own
/// `op_endpoint` are both required: an answer claiming another issuer is not a
/// sign-in, whatever it says about the id.
fn parse_openid_answer(query: &str) -> Result<String, String> {
    let pairs = parse_pairs(query);
    if pair_value(&pairs, "openid.mode").as_deref() != Some("id_res") {
        return Err("Steam did not answer with a sign-in result — nothing was stored.".to_string());
    }
    let endpoint = pair_value(&pairs, "openid.op_endpoint").unwrap_or_default();
    if !is_steam_endpoint(&endpoint) {
        return Err(
            "the answer did not come from Steam's OpenID endpoint, so nothing was stored."
                .to_string(),
        );
    }
    let claimed = pair_value(&pairs, "openid.claimed_id").unwrap_or_default();
    steam_id_from_claimed(&claimed)
        .ok_or_else(|| "Steam's answer carried no SteamID, so nothing was stored.".to_string())
}

/// Ask Steam, server to server, whether that assertion is real. The browser's
/// word is worth nothing here: `check_authentication` is the half that cannot
/// be forged by a page that merely reached the loopback port.
async fn check_authentication(query: &str) -> Result<(), String> {
    let form: Vec<(String, String)> = parse_pairs(query)
        .into_iter()
        .map(|(key, value)| {
            if key == "openid.mode" {
                (key, "check_authentication".to_string())
            } else {
                (key, value)
            }
        })
        .collect();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| error.without_url().to_string())?;
    let body = client
        .post(OPENID_ENDPOINT)
        .form(&form)
        .send()
        .await
        .map_err(|error| error.without_url().to_string())?
        .text()
        .await
        .map_err(|error| error.without_url().to_string())?;
    if body.lines().any(|line| line.trim() == "is_valid:true") {
        Ok(())
    } else {
        Err("Steam did not confirm the sign-in, so nothing was stored.".to_string())
    }
}

fn read_session(app_data: &Path) -> Option<SteamSession> {
    let bytes = std::fs::read(session_file(app_data)).ok()?;
    let session: SteamSession = serde_json::from_slice(&bytes).ok()?;
    (!session.steam_id.trim().is_empty()).then_some(session)
}

fn write_session(app_data: &Path, steam_id: &str) -> Result<(), String> {
    let path = session_file(app_data);
    let temp = path.with_extension("json.tmp");
    let session = SteamSession {
        steam_id: steam_id.to_string(),
        signed_in_ms: now_ms(),
    };
    let bytes = serde_json::to_vec_pretty(&session).map_err(|error| error.to_string())?;
    std::fs::write(&temp, bytes)
        .map_err(|error| format!("the Steam session could not be written: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temp, &path)
        .map_err(|error| format!("the Steam session could not be stored: {error}"))?;
    Ok(())
}

/// Forget the identity. The store card never depended on it.
pub fn sign_out(app_data: &Path) -> Result<bool, String> {
    let path = session_file(app_data);
    let existed = path.exists();
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(existed),
        Err(error) => Err(format!("the Steam session could not be cleared: {error}")),
    }
}

fn listener() -> Result<TcpListener, String> {
    let listener = TcpListener::bind(("127.0.0.1", port())).map_err(|error| {
        format!(
            "the Steam sign-in listener could not open port {}{} — another sign-in may already be waiting",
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
        .map_err(|error| format!("the Steam sign-in listener could not be prepared: {error}"))?;
    Ok(listener)
}

fn query_of(request_line: &str) -> Option<String> {
    let path = request_line.split_whitespace().nth(1)?;
    let (_, query) = path.split_once('?')?;
    Some(query.to_string())
}

fn state_of(query: &str) -> Option<String> {
    pair_value(&parse_pairs(query), "state")
}

/// Wait for Steam's redirect, and only accept the one carrying OUR state. A
/// stranger at the port is answered and the listener keeps waiting: one foreign
/// request must not end a sign-in somebody is halfway through.
fn wait_for_answer(
    listener: TcpListener,
    expected: &str,
) -> Result<(TcpStream, String), String> {
    let deadline = Instant::now() + WAIT;
    loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buffer = [0u8; 8192];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let line = request.lines().next().unwrap_or("").to_string();
                let query = query_of(&line).unwrap_or_default();
                if state_of(&query).as_deref() != Some(expected) {
                    let _ = stream.write_all(
                        b"HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nnot this sign-in\n",
                    );
                    continue;
                }
                return Ok((stream, query));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(format!(
                        "the Steam sign-in was not finished within {} seconds — nothing changed",
                        WAIT.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                return Err(format!(
                    "the Steam sign-in listener could not accept a connection: {error}"
                ))
            }
        }
    }
}

/// The page the browser lands on: the outcome, and the way back to the app when
/// the caller named one (a page that IS the screen has no back button).
fn answer(stream: &mut TcpStream, outcome: &Result<String, String>, back: Option<&str>) {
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
    let page = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>TheDorey · Steam</title>\
         <style>body{{font:16px/1.5 system-ui,sans-serif;margin:3rem;max-width:34rem}}</style>\
         {body}"
    );
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        page.len(),
        page
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// Start the flow WITHOUT waiting: the listener is bound and the sign-in URL is
/// answered at once, so a kiosk page can navigate itself and a desktop can hand
/// the URL to the OS browser. The thread verifies Steam's assertion and stores
/// the SteamID before it answers the browser.
pub fn begin(app_data: &Path, back: Option<String>) -> Result<SteamBegin, String> {
    let listener = listener()?;
    let state = random_state();
    let redirect_uri = format!("http://localhost:{}/steam/callback", port());
    let url = openid_url(&redirect_uri, &state);
    let data = app_data.to_path_buf();
    std::thread::spawn(move || {
        let outcome = wait_for_answer(listener, &state).and_then(|(mut stream, query)| {
            let outcome = tauri::async_runtime::block_on(async {
                check_authentication(&query).await?;
                let steam_id = parse_openid_answer(&query)?;
                write_session(&data, &steam_id)?;
                Ok::<String, String>(format!("Signed in to Steam as {steam_id}."))
            });
            answer(&mut stream, &outcome, back.as_deref());
            outcome
        });
        match outcome {
            Ok(sentence) => println!("[steam] {sentence}"),
            Err(error) => println!("[steam] the sign-in failed: {error}"),
        }
    });
    Ok(SteamBegin { url, redirect_uri })
}

fn presence_label(state: Option<i64>, game: Option<&str>) -> String {
    if let Some(game) = game.map(str::trim).filter(|game| !game.is_empty()) {
        return format!("in game: {game}");
    }
    match state {
        Some(0) => "offline",
        Some(1) => "online",
        Some(2) => "busy",
        Some(3) => "away",
        Some(4) => "snoozing",
        Some(5) => "looking to trade",
        Some(6) => "looking to play",
        _ => "unknown",
    }
    .to_string()
}

/// One `GetPlayerSummaries` answer. The person's own profile URL is what Steam
/// sends; the id-built one is only the fallback.
pub fn parse_summaries(body: &str, steam_id: &str) -> Option<SteamAccount> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let players = value.get("response")?.get("players")?.as_array()?;
    let player = players
        .iter()
        .find(|player| player.get("steamid").and_then(|v| v.as_str()) == Some(steam_id))
        .or_else(|| players.first())?;
    let text = |key: &str| {
        player
            .get(key)
            .and_then(|value| value.as_str())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    let game = text("gameextrainfo");
    let state = player.get("personastate").and_then(|value| value.as_i64());
    Some(SteamAccount {
        signed_in: true,
        steam_id: Some(steam_id.to_string()),
        persona_name: text("personaname"),
        avatar_url: text("avatarfull").or_else(|| text("avatarmedium")).or_else(|| text("avatar")),
        profile_url: text("profileurl")
            .or_else(|| Some(format!("https://steamcommunity.com/profiles/{steam_id}"))),
        presence: Some(presence_label(state, game.as_deref())),
        game_name: game,
        note: None,
    })
}

/// Who is signed in on this box, plus the profile the machine's key can read.
/// A keyless box still names the account — it just cannot read the profile, and
/// `note` says which of the two is missing.
pub async fn account(store: &Store, app_data: &Path) -> SteamAccount {
    let Some(session) = read_session(app_data) else {
        return SteamAccount::default();
    };
    let mut account = SteamAccount {
        signed_in: true,
        steam_id: Some(session.steam_id.clone()),
        profile_url: Some(format!("https://steamcommunity.com/profiles/{}", session.steam_id)),
        presence: None,
        ..Default::default()
    };
    let Some(key) = key(store) else {
        account.note = Some(
            "A Steam Web API key is needed to read the profile — add one above."
                .to_string(),
        );
        return account;
    };
    let Ok(mut url) = reqwest::Url::parse(SUMMARIES) else {
        account.note = Some("Steam's profile address could not be built.".to_string());
        return account;
    };
    url.query_pairs_mut()
        .append_pair("key", &key)
        .append_pair("steamids", &session.steam_id);
    match http_get(url).await {
        Ok(body) => match parse_summaries(&body, &session.steam_id) {
            Some(read) => {
                account.persona_name = read.persona_name;
                account.avatar_url = read.avatar_url;
                account.profile_url = read.profile_url.or(account.profile_url);
                account.presence = read.presence;
                account.game_name = read.game_name;
            }
            None => {
                account.note = Some("Steam answered no profile for this SteamID.".to_string());
            }
        },
        Err(why) => account.note = Some(format!("Steam did not answer the profile: {why}")),
    }
    account
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_store_search_answer_names_the_first_app() {
        let body = r#"{"total":2,"items":[
            {"type":"app","name":"Valve Test App","id":570,"price":{"currency":"USD","final":0}},
            {"type":"app","name":"Something Else","id":999}
        ]}"#;
        assert_eq!(parse_search(body), Some((570, "Valve Test App".to_string())));
        assert_eq!(parse_search(r#"{"total":0,"items":[]}"#), None);
        assert_eq!(parse_search("not json"), None);
    }

    #[test]
    fn a_store_page_becomes_the_card_the_page_draws() {
        let body = r#"{"570":{"success":true,"data":{
            "name":"Dota 2",
            "header_image":"https://cdn.example/dota.jpg",
            "short_description":"A free game.",
            "genres":[{"id":"1","description":"Action"},{"id":"37","description":"Free to Play"}],
            "is_free":true,
            "release_date":{"date":"9 Jul, 2013"},
            "platforms":{"windows":true,"mac":true,"linux":false}
        }}}"#;
        let facts = parse_details(body, 570).expect("the page parses");
        assert_eq!(facts.name, "Dota 2");
        assert_eq!(facts.store_url, "https://store.steampowered.com/app/570/");
        assert_eq!(facts.genres, vec!["Action", "Free to Play"]);
        assert_eq!(facts.price.as_deref(), Some("Free"));
        assert_eq!(facts.release.as_deref(), Some("9 Jul, 2013"));
        assert_eq!(facts.platforms, vec!["Windows", "macOS"]);
        assert_eq!(facts.header_url.as_deref(), Some("https://cdn.example/dota.jpg"));
    }

    #[test]
    fn a_paid_game_carries_the_price_the_store_quotes() {
        let body = r#"{"10":{"success":true,"data":{
            "name":"Counter-Strike",
            "price_overview":{"currency":"USD","final_formatted":"$9.99"},
            "platforms":{"windows":true}
        }}}"#;
        let facts = parse_details(body, 10).expect("the page parses");
        assert_eq!(facts.price.as_deref(), Some("$9.99"));
        assert!(facts.release.is_none(), "an absent release date is not a sentence");
    }

    #[test]
    fn a_refused_store_page_is_not_a_card() {
        // DLC, a region-blocked page and a delisted app all answer success:false.
        assert_eq!(
            parse_details(r#"{"570":{"success":false}}"#, 570),
            None
        );
        assert_eq!(parse_details(r#"{"999":{"success":true}}"#, 999), None);
        assert_eq!(parse_details("", 570), None);
    }

    #[test]
    fn a_player_count_is_read_only_from_a_successful_answer() {
        assert_eq!(
            parse_players(r#"{"response":{"player_count":12345,"result":1}}"#),
            Some(12_345)
        );
        assert_eq!(
            parse_players(r#"{"response":{"player_count":0,"result":1}}"#),
            Some(0)
        );
        // `result: 2` is Steam saying it has no stat for that app, not a zero.
        assert_eq!(
            parse_players(r#"{"response":{"player_count":0,"result":2}}"#),
            None
        );
        assert_eq!(parse_players(r#"{"response":{}}"#), None);
    }

    #[test]
    fn a_key_that_is_not_a_steam_key_is_refused() {
        assert!(valid_key("0123456789ABCDEF0123456789abcdef"));
        assert!(!valid_key("steamcommunity.com/dev/apikey"));
        assert!(!valid_key("0123456789ABCDEF0123456789abcde"), "31 is short");
        assert!(!valid_key("0123456789ABCDEF0123456789abcdef0"), "33 is long");
        assert!(!valid_key("not-a-key-but-the-right-length-xx"));
    }

    #[test]
    fn a_digit_query_is_an_app_id_and_a_name_is_not() {
        assert_eq!(app_id_from("570"), Some(570));
        assert_eq!(app_id_from(" 570 "), Some(570));
        assert_eq!(app_id_from("Dota 2"), None);
        assert_eq!(app_id_from("0"), None);
        assert_eq!(app_id_from(""), None);
    }

    #[test]
    fn a_cached_store_card_is_reused_within_its_day_and_no_longer() {
        let now = 1_000_000_000;
        assert!(cache_fresh(now - 60_000, now));
        assert!(cache_fresh(now, now));
        assert!(!cache_fresh(now - CACHE_TTL_MS, now));
        assert!(!cache_fresh(now - CACHE_TTL_MS - 1, now));
        // A clock that moved backwards must not make a card immortal-or-never.
        assert!(cache_fresh(now + 60_000, now));
    }

    #[test]
    fn a_steam_sign_in_asks_for_the_identity_steam_chooses() {
        let url = openid_url("http://localhost:8785/steam/callback", "abc123");
        assert!(url.starts_with(OPENID_ENDPOINT));
        assert!(url.contains("openid.mode=checkid_setup"));
        assert!(url.contains(
            "openid.identity=http%3A%2F%2Fspecs.openid.net%2Fauth%2F2.0%2Fidentifier_select"
        ));
        assert!(url.contains("state%3Dabc123"), "the state rides the return_to: {url}");
        assert!(url.contains("openid.realm=http%3A%2F%2Flocalhost%3A8785%2Fsteam%2Fcallback"));
    }

    #[test]
    fn an_answer_names_the_steam_id_it_was_issued_for() {
        let query = "openid.mode=id_res&openid.op_endpoint=https%3A%2F%2Fsteamcommunity.com%2Fopenid%2Flogin&openid.claimed_id=https%3A%2F%2Fsteamcommunity.com%2Fopenid%2Fid%2F76561197960287930&state=abc";
        assert_eq!(parse_openid_answer(query).unwrap(), "76561197960287930");
        // Steam has used both schemes over the years; both are its ids.
        let http = "openid.mode=id_res&openid.op_endpoint=http%3A%2F%2Fsteamcommunity.com%2Fopenid%2Flogin&openid.claimed_id=http%3A%2F%2Fsteamcommunity.com%2Fopenid%2Fid%2F76561197960287930";
        assert_eq!(parse_openid_answer(http).unwrap(), "76561197960287930");
    }

    #[test]
    fn an_answer_from_another_issuer_is_refused() {
        let query = "openid.mode=id_res&openid.op_endpoint=https%3A%2F%2Fevil.example%2Fopenid&openid.claimed_id=https%3A%2F%2Fsteamcommunity.com%2Fopenid%2Fid%2F76561197960287930";
        assert!(parse_openid_answer(query).is_err());
    }

    #[test]
    fn an_answer_without_the_identity_mode_is_refused() {
        assert!(parse_openid_answer("openid.mode=cancel").is_err());
        assert!(parse_openid_answer("").is_err());
        // A claimed id that is not a 17-digit SteamID.
        let short = "openid.mode=id_res&openid.op_endpoint=https%3A%2F%2Fsteamcommunity.com%2Fopenid%2Flogin&openid.claimed_id=https%3A%2F%2Fsteamcommunity.com%2Fopenid%2Fid%2F123";
        assert!(parse_openid_answer(short).is_err());
    }

    #[test]
    fn a_profile_becomes_the_account_card() {
        let body = r#"{"response":{"players":[{"steamid":"76561197960287930","personaname":"Derek","avatarfull":"https://avatars.example/derek.jpg","profileurl":"https://steamcommunity.com/id/derek/","personastate":1,"gameextrainfo":"Dota 2"}]}}"#;
        let account = parse_summaries(body, "76561197960287930").expect("the profile parses");
        assert!(account.signed_in);
        assert_eq!(account.persona_name.as_deref(), Some("Derek"));
        assert_eq!(account.presence.as_deref(), Some("in game: Dota 2"));
        assert_eq!(account.game_name.as_deref(), Some("Dota 2"));
        assert_eq!(
            account.avatar_url.as_deref(),
            Some("https://avatars.example/derek.jpg")
        );
        assert_eq!(
            account.profile_url.as_deref(),
            Some("https://steamcommunity.com/id/derek/")
        );
    }

    #[test]
    fn presence_falls_back_to_the_state_when_no_game_is_listed() {
        assert_eq!(presence_label(Some(1), None), "online");
        assert_eq!(presence_label(Some(0), None), "offline");
        assert_eq!(presence_label(Some(2), None), "busy");
        assert_eq!(presence_label(None, None), "unknown");
        assert_eq!(presence_label(Some(1), Some("  ")), "online");
    }

    #[test]
    fn a_session_round_trips_and_signing_out_clears_it() {
        let dir = std::env::temp_dir().join(format!("thedorey-steam-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        write_session(&dir, "76561197960287930").unwrap();
        assert_eq!(read_session(&dir).unwrap().steam_id, "76561197960287930");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(session_file(&dir))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "the session is owner-only");
        }
        assert!(sign_out(&dir).unwrap());
        assert!(read_session(&dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod library_tests {
    use super::*;

    #[test]
    fn an_owned_games_answer_becomes_the_grid_most_played_first() {
        let body = r#"{"response":{"game_count":2,"games":[
            {"appid":730,"name":"Counter-Strike 2","playtime_forever":0,"playtime_2weeks":45,"rtime_last_played":1790000000},
            {"appid":570,"name":"Dota 2","playtime_forever":745,"img_icon_url":"abc123"}
        ]}}"#;
        let games = parse_owned(body).expect("a games list");
        assert_eq!(games.len(), 2);
        assert_eq!(games[0].name, "Dota 2");
        assert_eq!(games[0].playtime_minutes, 745);
        assert_eq!(
            games[0].header_url.as_deref(),
            Some("https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/570/header.jpg")
        );
        assert_eq!(games[1].playtime_two_weeks, 45);
        assert_eq!(games[1].last_played_ms, Some(1790000000_000));
    }

    #[test]
    fn art_status_reads_present_gone_and_unknown() {
        assert_eq!(art_status(200), Some(true));
        assert_eq!(art_status(404), Some(false));
        assert_eq!(art_status(410), Some(false));
        assert_eq!(art_status(403), None);
        assert_eq!(art_status(503), None);
    }

    #[test]
    fn a_dead_header_is_cleared_and_a_live_one_kept() {
        let body = r#"{"response":{"game_count":2,"games":[
            {"appid":570,"name":"Dota 2","playtime_forever":745},
            {"appid":367540,"name":"Starbound - Unstable","playtime_forever":0}
        ]}}"#;
        let mut games = parse_owned(body).expect("a games list");
        let mut cache = HashMap::new();
        cache.insert(570, ArtCheck { ok: true, checked_ms: 1 });
        cache.insert(367540, ArtCheck { ok: false, checked_ms: 1 });

        apply_art_cache(&mut games, &cache);

        let live = games.iter().find(|g| g.app_id == 570).unwrap();
        let dead = games.iter().find(|g| g.app_id == 367540).unwrap();
        assert!(live.header_url.is_some());
        assert!(dead.header_url.is_none());
        assert!(dead.icon_url.is_none());
    }

    #[test]
    fn a_private_profile_answers_no_list_at_all() {
        assert!(parse_owned(r#"{"response":{}}"#).is_none());
        assert!(parse_owned("not json").is_none());
    }

    #[test]
    fn a_games_news_loses_the_bbcode_and_keeps_the_words() {
        let body = r#"{"appnews":{"appid":570,"newsitems":[
            {"title":"The International returns","url":"https://store.steampowered.com/news/1","author":"Valve","contents":"[b]Big[/b] news [url=https://x]here[/url].","date":1790000000,"feedlabel":"Steam"}
        ]}}"#;
        let items = parse_news(body);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].contents, "Big news here.");
        assert_eq!(items[0].date_ms, Some(1790000000_000));
        assert_eq!(items[0].feed, "Steam");
        assert!(parse_news(r#"{"appnews":{"appid":570,"newsitems":[]}}"#).is_empty());
    }
}
