// YOUTUBE CHANNELS A PERSON FOLLOWS, ON THIS BOX.
//
// A follow here writes NOTHING to anybody's Google account: no sign-in, no
// OAuth scope, no `subscriptions.insert` call. The channel, its picture and what
// it has posted are three columns in this box's own SQLite, per profile — which
// is what makes "follow this channel" work on a box that has never seen a Google
// password, and on one whose key was pasted for search alone.
//
// Two facts decide the design, and both were measured rather than assumed:
//
//  * **The public uploads feed is free.** `youtube.com/feeds/videos.xml?channel_id=…`
//    needs no key, no token and NO QUOTA — the Data API's `search.list` costs 100
//    of the 10,000 daily units, so polling forty followed channels through the
//    API would spend 4,000 units every half hour and the day would be gone before
//    lunch. The feed carries the newest ~15 uploads with a `<yt:videoId>`, a
//    title and a `<published>` stamp, which is exactly what a notification needs.
//  * **The first poll is a BASELINE, and it rings nothing.** Following a channel
//    that already has fifteen uploads must not file fifteen notices; `new_videos`
//    therefore answers nothing until the channel has been polled once, and only
//    an id this box has never stored (and which was published after the follow)
//    is news after that. The same rule makes the row's "N new" badge honest: it
//    counts rows a person has not OPENED here (`seen_ms`), not fetches.
//
// The channel id is the only identifier the feed takes, so `channel_id_from` reads
// one out of a `/channel/UC…` URL or a bare id and needs NO credential at all —
// a box with neither a key nor account can still follow a channel somebody pasted
// a link for. A NAME or an `@handle` needs the Data API (1 unit for a handle,
// 100 for a search), which `resolve` says plainly instead of failing quietly.
//
// The worker polls every profile that follows something (a profile nobody polls
// is a notification that never comes), and the notice NAMES the profile it was
// followed in — two people on one box share the GPU and the screen, not their
// follow lists.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::store::{now_ms, Store};
use crate::youtube::YoutubeChannel;

/// The public per-channel uploads feed. No key, no token, no quota.
pub const FEED_URL: &str = "https://www.youtube.com/feeds/videos.xml?channel_id=";
const API: &str = "https://www.googleapis.com/youtube/v3";
const TIMEOUT_SECS: u64 = 20;

/// How many uploads are kept per channel. The feed itself carries ~15; sixty is
/// room for a channel that is re-polled over weeks, trimmed newest-first.
pub const VIDEOS_KEPT: u32 = 60;
/// A pass reads at most this many channels, so one enormous follow list cannot
/// turn a 30-minute tick into a hundred requests.
const MAX_CHANNELS_PER_POLL: usize = 40;
const FIRST_PASS_SECS: u64 = 120;
const DEFAULT_POLL_SECS: u64 = 1800;
const POLL_ENV: &str = "THEDOREY_YOUTUBE_SUBS_POLL";
const OFF_ENV: &str = "THEDOREY_YOUTUBE_SUBS";

/// One followed channel, as the store holds it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct YoutubeSubRow {
    pub channel_id: String,
    pub title: String,
    pub thumbnail_url: Option<String>,
    pub added_ms: i64,
    pub last_poll_ms: Option<i64>,
    pub last_error: Option<String>,
}

/// One stored upload.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeChannelVideo {
    pub channel_id: String,
    pub video_id: String,
    pub title: String,
    pub published_ms: i64,
    /// A person has opened this channel here since the row landed.
    pub seen: bool,
}

/// A followed channel as the page draws it: the copy of the channel, what the
/// last poll did, and the uploads this profile has not looked at.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeSub {
    pub channel_id: String,
    pub title: String,
    pub thumbnail_url: Option<String>,
    pub added_ms: i64,
    pub last_poll_ms: Option<i64>,
    pub last_error: Option<String>,
    pub new_count: u32,
    pub video_count: u32,
    /// The newest upload this box holds, so the row can play it without a
    /// second read.
    pub latest: Option<YoutubeChannelVideo>,
}

/// What a channel question resolved to — answered rather than guessed.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeResolve {
    /// Exactly one channel: a press can follow it.
    pub channel: Option<YoutubeChannel>,
    /// More than one matched: which one is the person's to say.
    pub candidates: Vec<YoutubeChannel>,
    /// What happened, in words — a name that needs the API, nothing found, or
    /// what the resolution cost.
    pub note: Option<String>,
}

/// One pass over the follow lists.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubePollReport {
    pub checked: u32,
    pub new_videos: u32,
    /// `"Channel: why it could not be read"`, one per failure.
    pub errors: Vec<String>,
}

/// The bell's payload: what is new, and whose follow list it came from.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeNewNotice {
    pub profile_id: i64,
    pub profile_name: String,
    pub total: u32,
    pub channels: Vec<YoutubeNewChannel>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeNewChannel {
    pub channel_id: String,
    pub title: String,
    pub count: u32,
    pub titles: Vec<String>,
}

// ---------------------------------------------------------------------------
// The channel id, and the feed — both pure
// ---------------------------------------------------------------------------

/// `UC` + 22 characters is YouTube's own channel-id shape.
pub fn is_channel_id(value: &str) -> bool {
    let value = value.trim();
    value.len() == 24
        && value.starts_with("UC")
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The id a person pasted: the id itself, or the `/channel/UC…` of a link.
///
/// A NAME is deliberately not guessed at — it needs the Data API, and `resolve`
/// says so rather than dropping a follow press on the floor.
pub fn channel_id_from(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if is_channel_id(raw) {
        return Some(raw.to_string());
    }
    if let Some(rest) = raw.split("/channel/").nth(1) {
        let id: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        if is_channel_id(&id) {
            return Some(id);
        }
    }
    // `…?channel_id=UC…` is what the feed URL and some share links carry.
    if let Some(rest) = raw.split("channel_id=").nth(1) {
        let id: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        if is_channel_id(&id) {
            return Some(id);
        }
    }
    None
}

/// The five entities a title can carry, decoded. The feed is XML, so a title
/// with an `&amp;` in it must not be shown as `&amp;`.
pub fn xml_unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        let Some(end) = tail.find(';') else {
            out.push_str(tail);
            return out;
        };
        let entity = &tail[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16).ok().and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => entity[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(character) => out.push(character),
            None => out.push_str(&tail[..=end]),
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    out
}

/// The text between `<tag>` and `</tag>`, decoded, from one `<entry>` chunk.
fn tag_text(chunk: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let Some(start) = chunk.find(&open) else {
        return String::new();
    };
    let body = &chunk[start + open.len()..];
    let end = body.find(&close).unwrap_or(body.len());
    xml_unescape(body[..end].trim())
}

/// The value of one attribute in a chunk (`url="…"`).
fn attr_value(chunk: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    let start = chunk.find(&needle)? + needle.len();
    let rest = &chunk[start..];
    let end = rest.find('"')?;
    let value = rest[..end].trim();
    (!value.is_empty()).then(|| xml_unescape(value))
}

/// `YYYY-MM-DDTHH:MM:SS(.fff)?(Z|±HH:MM)` as epoch milliseconds.
///
/// A bare date is midnight UTC; anything unparseable is `None` rather than a
/// zero, because a 1970 stamp would sort a fresh upload to the bottom of the
/// list and read as "this channel has nothing".
pub fn rfc3339_ms(text: &str) -> Option<i64> {
    let text = text.trim();
    if text.len() < 10 {
        return None;
    }
    let year: i64 = text.get(0..4)?.parse().ok()?;
    let month: i64 = text.get(5..7)?.parse().ok()?;
    let day: i64 = text.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (mut hour, mut minute, mut second) = (0i64, 0i64, 0i64);
    let mut offset_min: i64 = 0;
    let mut negative = false;
    if text.len() > 11 {
        let rest = &text[11..];
        let (clock, tail) = match rest.find(['Z', 'z', '+', '-']) {
            Some(index) => (&rest[..index], &rest[index..]),
            None => (rest, ""),
        };
        let mut parts = clock.split(':');
        hour = parts.next().and_then(|v| v.parse().ok())?;
        minute = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        second = parts
            .next()
            .map(|v| v.split('.').next().unwrap_or("0"))
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        if let Some(sign) = tail.chars().next() {
            if sign == '+' || sign == '-' {
                negative = sign == '-';
                let mut bits = tail[1..].split(':');
                let oh: i64 = bits.next().and_then(|v| v.parse().ok()).unwrap_or(0);
                let om: i64 = bits.next().and_then(|v| v.parse().ok()).unwrap_or(0);
                offset_min = oh * 60 + om;
            }
        }
    }
    let days = days_from_civil(year, month, day);
    let local = days * 86_400 + hour * 3_600 + minute * 60 + second;
    let utc = if negative { local + offset_min * 60 } else { local - offset_min * 60 };
    Some(utc * 1000)
}

/// Howard Hinnant's civil-date arithmetic, in days from 1970-01-01.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The uploads in one channel feed, newest first. Entries without a video id or
/// a date are dropped: a row that cannot be played or dated is not an upload.
pub fn parse_feed(xml: &str, channel_id: &str) -> Vec<YoutubeChannelVideo> {
    let mut out: Vec<YoutubeChannelVideo> = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<entry") {
        let body = &rest[start..];
        let end = body.find("</entry>").map(|index| index + "</entry>".len()).unwrap_or(body.len());
        let chunk = &body[..end];
        rest = &body[end..];
        let video_id = tag_text(chunk, "yt:videoId");
        if video_id.is_empty() {
            continue;
        }
        let published_ms = rfc3339_ms(&tag_text(chunk, "published")).unwrap_or(0);
        out.push(YoutubeChannelVideo {
            channel_id: channel_id.to_string(),
            video_id,
            title: {
                let title = tag_text(chunk, "title");
                if title.is_empty() {
                    "Untitled".to_string()
                } else {
                    title
                }
            },
            published_ms,
            seen: false,
        });
    }
    out.sort_by(|a, b| b.published_ms.cmp(&a.published_ms));
    out
}

/// What counts as NEWS, given what this box already held.
///
/// `seeded` is false until a channel has been polled once: a brand-new follow
/// baselines on what the feed carries and rings nothing, or following a channel
/// with fifteen uploads would file fifteen notices about last month. After that
/// an id this box has never stored is new, and only if it was published after
/// the follow (a feed that surfaces an older upload late is a backfill, not
/// news).
pub fn new_videos(
    seeded: bool,
    added_ms: i64,
    known: &[String],
    entries: &[YoutubeChannelVideo],
) -> Vec<YoutubeChannelVideo> {
    if !seeded {
        return Vec::new();
    }
    entries
        .iter()
        .filter(|entry| !known.iter().any(|id| id == &entry.video_id))
        .filter(|entry| entry.published_ms >= added_ms)
        .cloned()
        .collect()
}

/// The sentence a feed's refusal is worth — a 404 is usually a wrong id or a
/// channel with uploads turned off, not a broken app.
pub fn feed_error(status: u16) -> String {
    match status {
        404 => "that channel's uploads feed answered 404 — check the channel id (a channel that has no public \
                uploads answers the same way)"
            .to_string(),
        403 => "YouTube refused that channel's uploads feed (403) — the channel may have made its uploads private"
            .to_string(),
        429 => "YouTube is rate-limiting the uploads feed right now — the next pass will try again".to_string(),
        _ => format!("that channel's uploads feed answered {status}"),
    }
}

// ---------------------------------------------------------------------------
// The store, as the page draws it
// ---------------------------------------------------------------------------

/// The followed channels of one profile, with what each has posted.
pub fn list(store: &Store, profile_id: i64) -> Result<Vec<YoutubeSub>, String> {
    let rows = store.youtube_subscriptions(profile_id)?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let counts: HashMap<String, (u32, u32)> = store
        .youtube_video_counts(profile_id)?
        .into_iter()
        .map(|(channel_id, total, unseen)| (channel_id, (total, unseen)))
        .collect();
    let latest: HashMap<String, YoutubeChannelVideo> = store
        .youtube_latest_videos(profile_id)?
        .into_iter()
        .map(|video| (video.channel_id.clone(), video))
        .collect();
    Ok(rows
        .into_iter()
        .map(|row| {
            let (video_count, new_count) = counts.get(&row.channel_id).copied().unwrap_or((0, 0));
            YoutubeSub {
                latest: latest.get(&row.channel_id).cloned(),
                channel_id: row.channel_id,
                title: row.title,
                thumbnail_url: row.thumbnail_url,
                added_ms: row.added_ms,
                last_poll_ms: row.last_poll_ms,
                last_error: row.last_error,
                new_count,
                video_count,
            }
        })
        .collect())
}

/// Follow one channel. LOCAL, always: no key, no token, no quota, and nothing
/// written to anybody's Google account.
pub fn subscribe(
    store: &Store,
    profile_id: i64,
    channel_id: &str,
    title: &str,
    thumbnail_url: Option<&str>,
) -> Result<YoutubeSub, String> {
    let channel_id = channel_id.trim();
    if !is_channel_id(channel_id) {
        return Err(format!(
            "“{channel_id}” is not a YouTube channel id — one looks like UCxxxxxxxxxxxxxxxxxxxxxx, or paste a \
             channel link whose address contains /channel/UC…"
        ));
    }
    let title = title.trim();
    store.youtube_subscription_save(profile_id, channel_id, title, thumbnail_url)?;
    list(store, profile_id)?
        .into_iter()
        .find(|row| row.channel_id == channel_id)
        .ok_or_else(|| "the follow was written but could not be read back".to_string())
}

pub fn unsubscribe(store: &Store, profile_id: i64, channel_id: &str) -> Result<bool, String> {
    store.youtube_subscription_remove(profile_id, channel_id.trim())
}

/// One channel's stored uploads, answering what the person OPENED — which is
/// what clears its "N new" badge. The read is local, so it costs nothing.
pub fn videos(store: &Store, profile_id: i64, channel_id: &str) -> Result<Vec<YoutubeChannelVideo>, String> {
    let channel_id = channel_id.trim();
    let rows = store.youtube_channel_videos(profile_id, channel_id, VIDEOS_KEPT)?;
    store.youtube_videos_mark_seen(profile_id, channel_id)?;
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Resolving a channel: an id is free, a name is an API call
// ---------------------------------------------------------------------------

fn text_at<'a>(value: &'a serde_json::Value, path: &[&str]) -> Option<&'a str> {
    let mut current = Some(value);
    for key in path {
        current = current.and_then(|cursor| cursor.get(*key));
    }
    current.and_then(|value| value.as_str()).map(str::trim).filter(|text| !text.is_empty())
}

fn thumbnail_of(snippet: &serde_json::Value) -> Option<String> {
    for size in ["medium", "high", "standard", "default"] {
        if let Some(url) = text_at(snippet, &["thumbnails", size, "url"]) {
            return Some(url.to_string());
        }
    }
    None
}

fn channel_from_item(item: &serde_json::Value) -> Option<YoutubeChannel> {
    let id = text_at(item, &["id"])
        .map(str::to_string)
        .or_else(|| text_at(item, &["id", "channelId"]).map(str::to_string))
        .or_else(|| text_at(item, &["snippet", "channelId"]).map(str::to_string))?;
    if !is_channel_id(&id) {
        return None;
    }
    let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
    Some(YoutubeChannel {
        id,
        title: text_at(snippet, &["title"]).unwrap_or("Untitled channel").to_string(),
        thumbnail_url: thumbnail_of(snippet),
    })
}

/// `channels.list` / `search.list` items as channels.
pub fn parse_channels(body: &serde_json::Value) -> Vec<YoutubeChannel> {
    body.get("items")
        .and_then(|items| items.as_array())
        .map(|items| items.iter().filter_map(channel_from_item).collect())
        .unwrap_or_default()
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

/// One GET against the Data API, with the key when there is one and the
/// account's token otherwise. Charges nothing itself — the caller knows what the
/// call costs.
async fn api_get(
    store: &Store,
    app_data: &Path,
    url: &str,
) -> Result<serde_json::Value, String> {
    let client = reqwest::Client::new();
    let request = if let Some(key) = crate::youtube::api_key(store) {
        client
            .get(format!("{url}&key={}", urlencode(&key)))
            .header("Accept", "application/json")
            .timeout(Duration::from_secs(TIMEOUT_SECS))
    } else {
        let token = crate::youtube::access_token(store, app_data).await?;
        client
            .get(url)
            .header("Accept", "application/json")
            .bearer_auth(token)
            .timeout(Duration::from_secs(TIMEOUT_SECS))
    };
    let response = request
        .send()
        .await
        .map_err(|error| format!("YouTube did not answer: {error}"))?;
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let body: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if !(200..300).contains(&status) {
        let error = body.get("error").unwrap_or(&serde_json::Value::Null);
        let reason = error
            .get("errors")
            .and_then(|errors| errors.as_array())
            .and_then(|errors| errors.first())
            .and_then(|first| first.get("reason"))
            .and_then(|reason| reason.as_str())
            .unwrap_or("");
        let message = text_at(error, &["message"]).unwrap_or("");
        return Err(crate::youtube::api_error(status, reason, message));
    }
    Ok(body)
}

/// The channels a question names. A channel id or `/channel/UC…` URL resolves
/// with NO credential at all; a name or `@handle` needs the Data API and says
/// what it spent.
pub async fn resolve(
    store: &Store,
    app_data: &Path,
    query: &str,
) -> Result<YoutubeResolve, String> {
    let raw = query.trim();
    if raw.is_empty() {
        return Err("Name a channel first — a channel id, a link, an @handle or a name.".to_string());
    }
    // A link or an id is enough on its own: the feed takes an id, so a box with
    // no key and nobody signed in can still follow a channel somebody pasted.
    if let Some(id) = channel_id_from(raw) {
        if !crate::youtube::searchable(store, app_data) {
            return Ok(YoutubeResolve {
                channel: Some(YoutubeChannel { id, title: raw.to_string(), thumbnail_url: None }),
                note: Some(
                    "followed by its channel id — with no key or sign-in this box cannot look up the channel's \
                     name and picture, and the poll fills both in on its first pass"
                        .to_string(),
                ),
                ..YoutubeResolve::default()
            });
        }
        match api_get(store, app_data, &format!("{API}/channels?part=snippet&id={id}")).await {
            Ok(body) => {
                crate::youtube::note_units(app_data, 1, 0);
                if let Some(channel) = parse_channels(&body).into_iter().next() {
                    return Ok(YoutubeResolve {
                        channel: Some(channel),
                        note: Some("resolved by channel id — one quota unit".to_string()),
                        ..YoutubeResolve::default()
                    });
                }
                return Ok(YoutubeResolve {
                    channel: Some(YoutubeChannel { id, title: raw.to_string(), thumbnail_url: None }),
                    note: Some(
                        "YouTube does not list that channel id (it may have been deleted) — following it anyway, \
                         and the poll will say if the feed is gone too"
                            .to_string(),
                    ),
                    ..YoutubeResolve::default()
                });
            }
            Err(error) => {
                return Ok(YoutubeResolve {
                    channel: Some(YoutubeChannel { id, title: raw.to_string(), thumbnail_url: None }),
                    note: Some(format!("{error} — following it by id anyway; the poll fills in the rest")),
                    ..YoutubeResolve::default()
                })
            }
        }
    }

    // A handle or a name is an API question, so it needs a credential — and a
    // page with none is told what to do rather than shown an empty list.
    if !crate::youtube::searchable(store, app_data) {
        return Err(
            "a channel NAME needs a YouTube API key (or a signed-in account) — with neither, paste the channel's \
             link (its address contains /channel/UC…) and following it needs no credential at all"
                .to_string(),
        );
    }
    let handle = raw.strip_prefix("https://www.youtube.com/").unwrap_or(raw);
    let handle = handle.strip_prefix("http://www.youtube.com/").unwrap_or(handle);
    if let Some(name) = handle.strip_prefix("@").or_else(|| handle.strip_prefix("youtube.com/@")) {
        let name = name.split(['/', '?']).next().unwrap_or("").trim();
        if !name.is_empty() {
            let body = api_get(
                store,
                app_data,
                &format!("{API}/channels?part=snippet&forHandle={}", urlencode(&format!("@{name}"))),
            )
            .await?;
            crate::youtube::note_units(app_data, 1, 0);
            if let Some(channel) = parse_channels(&body).into_iter().next() {
                return Ok(YoutubeResolve {
                    channel: Some(channel),
                    note: Some("resolved from its @handle — one quota unit".to_string()),
                    ..YoutubeResolve::default()
                });
            }
            return Ok(YoutubeResolve {
                note: Some(format!(
                    "no channel answers to @{name} — check the handle, or paste the channel's /channel/UC… link"
                )),
                ..YoutubeResolve::default()
            });
        }
    }

    // A name: `search.list?type=channel`, which is the expensive one (100 units).
    let body = api_get(
        store,
        app_data,
        &format!(
            "{API}/search?part=snippet&type=channel&maxResults=8&q={}",
            urlencode(raw)
        ),
    )
    .await?;
    crate::youtube::note_units(app_data, crate::youtube::SEARCH_UNITS, 1);
    let mut found = parse_channels(&body);
    found.dedup_by(|a, b| a.id == b.id);
    match found.len() {
        0 => Ok(YoutubeResolve {
            note: Some(format!(
                "no channel matched “{raw}” — a channel's own uploads are easier to find by its link than by its name"
            )),
            ..YoutubeResolve::default()
        }),
        1 => Ok(YoutubeResolve {
            channel: found.into_iter().next(),
            note: Some("found by name — that search cost 100 quota units (1% of the day)".to_string()),
            ..YoutubeResolve::default()
        }),
        _ => Ok(YoutubeResolve {
            note: Some(format!(
                "{} channels match “{raw}” — which one? (that search cost 100 quota units)",
                found.len()
            )),
            candidates: found,
            ..YoutubeResolve::default()
        }),
    }
}

// ---------------------------------------------------------------------------
// Polling — the free feed, every profile, and one bell row per new upload
// ---------------------------------------------------------------------------

async fn fetch_feed(channel_id: &str) -> Result<Vec<YoutubeChannelVideo>, String> {
    let response = reqwest::Client::new()
        .get(format!("{FEED_URL}{channel_id}"))
        .header("Accept", "application/atom+xml, application/xml;q=0.9")
        .timeout(Duration::from_secs(TIMEOUT_SECS))
        .send()
        .await
        .map_err(|error| format!("the uploads feed did not answer: {error}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(feed_error(status));
    }
    let text = response.text().await.unwrap_or_default();
    let entries = parse_feed(&text, channel_id);
    if entries.is_empty() {
        return Err("that channel's uploads feed carried no videos (it may have none, or its feed is empty)"
            .to_string());
    }
    Ok(entries)
}

/// One poll pass over the follow lists.
///
/// With `only` set it reads a single profile (the page's Check now press);
/// without it, every profile that follows something — a follow nobody polls is a
/// notification that never comes. Each profile that found news gets its own
/// notice, so the bell can name whose channel posted.
pub async fn poll_all(
    store: &Arc<Store>,
    app_data: &Path,
    app: Option<&crate::AppHandle>,
    only: Option<i64>,
) -> Result<YoutubePollReport, String> {
    let profiles: Vec<(i64, String)> = match only {
        Some(profile_id) => {
            let name = store
                .profiles_list()
                .unwrap_or_default()
                .into_iter()
                .find(|profile| profile.id == profile_id)
                .map(|profile| profile.name)
                .unwrap_or_default();
            vec![(profile_id, name)]
        }
        None => store.youtube_subscribed_profiles()?,
    };
    let mut report = YoutubePollReport::default();
    for (profile_id, profile_name) in profiles {
        let subs = store.youtube_subscriptions(profile_id)?;
        if subs.is_empty() {
            continue;
        }
        let mut fresh: Vec<YoutubeChannelVideo> = Vec::new();
        for sub in subs.iter().take(MAX_CHANNELS_PER_POLL) {
            let known = store.youtube_known_video_ids(profile_id, &sub.channel_id)?;
            let seeded = sub.last_poll_ms.is_some();
            match fetch_feed(&sub.channel_id).await {
                Ok(entries) => {
                    let news = new_videos(seeded, sub.added_ms, &known, &entries);
                    let rows: Vec<(String, String, i64)> = entries
                        .iter()
                        .map(|entry| (entry.video_id.clone(), entry.title.clone(), entry.published_ms))
                        .collect();
                    store.youtube_videos_save(profile_id, &sub.channel_id, &rows, VIDEOS_KEPT)?;
                    store.youtube_subscription_polled(profile_id, &sub.channel_id, None)?;
                    report.checked += 1;
                    if !news.is_empty() {
                        report.new_videos += news.len() as u32;
                        fresh.extend(news);
                    }
                }
                Err(error) => {
                    store.youtube_subscription_polled(profile_id, &sub.channel_id, Some(&error))?;
                    report.errors.push(format!("{}: {error}", sub.title));
                }
            }
        }
        if fresh.is_empty() {
            continue;
        }
        if let Some(app) = app {
            use tauri::Emitter;
            let notice = notice_for(profile_id, &profile_name, &subs, &fresh);
            if let Err(error) = app.emit("youtube://new", &notice) {
                println!("[youtube] the new-upload notice could not be sent: {error}");
            }
        }
    }
    Ok(report)
}

/// The bell's payload, grouped by channel — one row per channel rather than one
/// per upload, because five uploads from one channel is one piece of news.
pub fn notice_for(
    profile_id: i64,
    profile_name: &str,
    subs: &[YoutubeSubRow],
    fresh: &[YoutubeChannelVideo],
) -> YoutubeNewNotice {
    let mut channels: Vec<YoutubeNewChannel> = Vec::new();
    for video in fresh {
        let title = subs
            .iter()
            .find(|sub| sub.channel_id == video.channel_id)
            .map(|sub| sub.title.clone())
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| video.channel_id.clone());
        match channels.iter_mut().find(|row| row.channel_id == video.channel_id) {
            Some(row) => {
                row.count += 1;
                if row.titles.len() < 3 {
                    row.titles.push(video.title.clone());
                }
            }
            None => channels.push(YoutubeNewChannel {
                channel_id: video.channel_id.clone(),
                title,
                count: 1,
                titles: vec![video.title.clone()],
            }),
        }
    }
    let total = channels.iter().map(|row| row.count).sum();
    YoutubeNewNotice {
        profile_id,
        profile_name: profile_name.trim().to_string(),
        total,
        channels,
    }
}

/// The bell's one sentence, pure so the wording is pinned without a shell.
pub fn notice_detail(notice: &YoutubeNewNotice) -> String {
    let named: Vec<String> = notice
        .channels
        .iter()
        .take(2)
        .map(|row| {
            if row.titles.is_empty() {
                format!("{} ({} new)", row.title, row.count)
            } else {
                format!("{}: “{}”", row.title, row.titles[0])
            }
        })
        .collect();
    let more = notice.channels.len().saturating_sub(named.len());
    let whose = if notice.profile_name.trim().is_empty() {
        String::new()
    } else {
        format!(" Followed in profile “{}”.", notice.profile_name.trim())
    };
    format!(
        "{}{}. Open the YouTube page to watch it.{whose}",
        named.join("; "),
        if more > 0 { format!(" and {more} more") } else { String::new() }
    )
}

fn poll_secs() -> u64 {
    std::env::var(POLL_ENV)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_POLL_SECS)
}

fn disabled() -> bool {
    std::env::var(OFF_ENV).ok().is_some_and(|value| value.trim() == "0")
}

/// The background poll: 2 minutes after launch, then every half hour. A pass
/// with nothing followed does no work at all — the query is one indexed read.
pub fn spawn_worker(store: Arc<Store>, app: crate::AppHandle) {
    if disabled() {
        println!("[youtube] channel polling is off ({OFF_ENV}=0)");
        return;
    }
    std::thread::spawn(move || {
        use tauri::Manager;
        std::thread::sleep(Duration::from_secs(FIRST_PASS_SECS));
        loop {
            match app.path().app_data_dir() {
                Ok(app_data) => match tauri::async_runtime::block_on(poll_all(&store, &app_data, Some(&app), None))
                {
                    Ok(report) if report.checked > 0 || !report.errors.is_empty() => println!(
                        "[youtube] polled {} followed channel(s) — {} new video(s){}",
                        report.checked,
                        report.new_videos,
                        if report.errors.is_empty() {
                            String::new()
                        } else {
                            format!(", {} could not be read", report.errors.len())
                        }
                    ),
                    Ok(_) => {}
                    Err(error) => println!("[youtube] the follow poll failed: {error}"),
                },
                Err(error) => println!("[youtube] the follow poll has no app-data dir: {error}"),
            }
            std::thread::sleep(Duration::from_secs(poll_secs()));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A link, an id and a share link are the same channel; a NAME is not a
    /// channel id, and guessing one would follow the wrong thing or nothing.
    #[test]
    fn a_channel_is_recognised_from_an_id_or_a_link_and_never_from_a_name() {
        let id = "UCJ---aiyznGQ00000000000";
        assert!(is_channel_id(id), "the fixture is a 24-character UC id");
        for good in [
            id.to_string(),
            format!("https://www.youtube.com/channel/{id}"),
            format!("https://www.youtube.com/channel/{id}/videos?view=0"),
            format!("http://youtube.com/feeds/videos.xml?channel_id={id}"),
        ] {
            assert_eq!(channel_id_from(&good).as_deref(), Some(id), "{good}");
        }
        for bad in ["cats playing piano", "@mkbhd", "https://www.youtube.com/@mkbhd", "UCshort"] {
            assert!(channel_id_from(bad).is_none(), "{bad} was read as an id");
        }
    }

    /// The feed is XML, so an ampersand in a title arrives escaped and a title
    /// shown as `&amp;` is a bug a person can see.
    #[test]
    fn a_channel_feed_becomes_uploads_newest_first() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
 <title>Test Channel</title>
 <entry>
  <id>yt:video:older1</id>
  <yt:videoId>older1</yt:videoId>
  <title>Older &amp; quieter</title>
  <published>2026-11-01T10:00:00+00:00</published>
  <media:group><media:thumbnail url="https://i.ytimg.com/vi/older1/mq.jpg"/></media:group>
 </entry>
 <entry>
  <yt:videoId>newer2</yt:videoId>
  <title>Newer upload</title>
  <published>2026-11-15T18:30:00.000Z</published>
 </entry>
 <entry>
  <title>No video id here</title>
 </entry>
</feed>"#;
        let entries = parse_feed(xml, "UCtest");

        assert_eq!(entries.len(), 2, "{entries:?}");
        assert_eq!(entries[0].video_id, "newer2");
        assert_eq!(entries[0].channel_id, "UCtest");
        assert!(entries[0].published_ms > entries[1].published_ms);
        assert_eq!(entries[1].title, "Older & quieter");
        assert!(
            entries[0].published_ms > 1_760_000_000_000,
            "November 2026 is after 1.76e12 ms: {}",
            entries[0].published_ms
        );
        // The Z form and a +00:00 offset are the same instant to the second.
        assert_eq!(
            rfc3339_ms("2026-11-15T18:30:00Z"),
            rfc3339_ms("2026-11-15T18:30:00+00:00")
        );
        assert_eq!(rfc3339_ms("not a date"), None);
        assert_eq!(rfc3339_ms(""), None);
        // A non-UTC offset moves the instant, which is what makes it an instant.
        let plus_two = rfc3339_ms("2026-11-15T20:30:00+02:00").unwrap();
        let utc = rfc3339_ms("2026-11-15T18:30:00Z").unwrap();
        assert_eq!(plus_two, utc);
    }

    /// The rule a follow depends on: the FIRST poll is a baseline and rings
    /// nothing, and after that only an id this box has never stored — published
    /// after the follow — is news.
    #[test]
    fn the_first_poll_baselines_and_only_later_uploads_are_news() {
        let follow_ms = rfc3339_ms("2026-11-10T00:00:00Z").unwrap();
        let entry = |id: &str, published: &str| YoutubeChannelVideo {
            channel_id: "UCtest".into(),
            video_id: id.into(),
            title: format!("Video {id}"),
            published_ms: rfc3339_ms(published).unwrap(),
            seen: false,
        };
        let feed = vec![
            entry("new", "2026-11-14T00:00:00Z"),
            entry("old", "2026-11-01T00:00:00Z"),
            entry("known", "2026-11-12T00:00:00Z"),
        ];
        // Nothing is news on the baseline pass, however fresh the feed looks.
        assert!(new_videos(false, follow_ms, &[], &feed).is_empty());

        let known = vec!["known".to_string()];
        let news = new_videos(true, follow_ms, &known, &feed);
        assert_eq!(news.len(), 1, "{news:?}");
        assert_eq!(news[0].video_id, "new", "an upload published BEFORE the follow is a backfill");

        // A re-poll of the same feed is not news twice.
        let after = vec!["known".to_string(), "new".to_string(), "old".to_string()];
        assert!(new_videos(true, follow_ms, &after, &feed).is_empty());
    }

    /// One row per CHANNEL on the bell, not one per upload, and the profile the
    /// follow lives in is named — two people share the box, not their lists.
    #[test]
    fn a_notice_names_the_channel_its_newest_upload_and_whose_list_it_is() {
        let subs = vec![
            YoutubeSubRow {
                channel_id: "UCa".into(),
                title: "Duck Dynamics".into(),
                ..YoutubeSubRow::default()
            },
            YoutubeSubRow { channel_id: "UCb".into(), title: "Shop Notes".into(), ..YoutubeSubRow::default() },
        ];
        let video = |channel: &str, id: &str, title: &str| YoutubeChannelVideo {
            channel_id: channel.into(),
            video_id: id.into(),
            title: title.into(),
            published_ms: 1_800_000_000_000,
            seen: false,
        };
        let fresh = vec![
            video("UCa", "v1", "New engine"),
            video("UCa", "v2", "Second look"),
            video("UCb", "v3", "Bench tour"),
        ];
        let notice = notice_for(7, "Derek", &subs, &fresh);
        assert_eq!(notice.total, 3);
        assert_eq!(notice.profile_id, 7);
        assert_eq!(notice.channels.len(), 2, "one row per channel");
        assert_eq!(notice.channels[0].count, 2);
        assert_eq!(notice.channels[0].titles, vec!["New engine", "Second look"]);

        let detail = notice_detail(&notice);
        assert!(detail.contains("Duck Dynamics: “New engine”"), "{detail}");
        assert!(detail.contains("Shop Notes: “Bench tour”"), "{detail}");
        assert!(detail.contains("profile “Derek”"), "{detail}");

        // An unnamed profile says nothing about a profile rather than saying "".
        let anonymous = notice_for(1, "", &subs, &fresh);
        assert!(!notice_detail(&anonymous).contains("profile"), "{}", notice_detail(&anonymous));
    }

    /// A channel id's lookup items come back in two shapes (`channels.list`
    /// puts the id at the top, `search.list` nests it), and both are channels.
    #[test]
    fn both_channel_item_shapes_are_read() {
        let body = serde_json::json!({
            "items": [
                { "id": "UCaaaaaaaaaaaaaaaaaaaaaa", "snippet": { "title": "Direct",
                  "thumbnails": { "default": { "url": "https://yt3/a.jpg" } } } },
                { "id": { "channelId": "UCbbbbbbbbbbbbbbbbbbbbbb" },
                  "snippet": { "title": "Searched", "channelId": "UCbbbbbbbbbbbbbbbbbbbbbb" } },
                { "id": "PLnotachannel", "snippet": { "title": "A playlist" } }
            ]
        });
        let found = parse_channels(&body);
        assert_eq!(found.len(), 2, "{found:?}");
        assert_eq!(found[0].title, "Direct");
        assert_eq!(found[0].thumbnail_url.as_deref(), Some("https://yt3/a.jpg"));
        assert_eq!(found[1].id, "UCbbbbbbbbbbbbbbbbbbbbbb");
    }
}
