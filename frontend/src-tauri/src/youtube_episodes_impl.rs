// ---- One channel's uploads, and an analysis per episode ---------------------
//
// "List a followed channel's episodes" is a different question from the follow
// feed. The public uploads feed (`youtube_subs.rs`) carries the newest ~15
// videos and costs nothing; the channel's own uploads PLAYLIST pages all the way
// back at ONE quota unit per page. This is that path — `channels.list` once for
// the playlist id, then `playlistItems.list` — kept on disk, so a second look
// costs nothing and a Load-more press is one unit rather than a hundred.
//
// The analysis is narrower than a podcast's, and the reason is the API rather
// than a shortcut: `captions.download` is owner-only (403 for anybody else) and
// this app never fetches media bytes, so there is no transcript to segment. What
// YouTube DOES publish is the creator's own description — which is where chapters
// live — so the segments here are the timestamps the creator wrote, and the model
// is asked only for a summary and topics. It is never asked to invent a section
// list, and nothing here claims to have watched the video.
const EPISODE_TTL_MS: i64 = 24 * 3_600_000;
const UPLOADS_TTL_MS: i64 = 7 * 24 * 3_600_000;
const SNIPPET_TTL_MS: i64 = 7 * 24 * 3_600_000;
const MAX_CACHED_PAGES: usize = 48;
const MAX_SEGMENTS: usize = 40;
const MAX_TOPICS: usize = 8;
const MAX_DESCRIPTION_CHARS: usize = 6_000;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeEpisode {
    pub video_id: String,
    pub title: String,
    /// The creator's own text. It is what the analysis reads, and it is already
    /// on the listing answer — so analysing an episode this box has listed
    /// costs NO quota at all.
    pub description: String,
    pub published_ms: i64,
    pub thumbnail_url: Option<String>,
}

impl YoutubeEpisode {
    /// The id a page never draws but a URL needs. Test-only: the page frames
    /// YouTube's own player from the id, so nothing in the shell builds a watch
    /// URL at runtime.
    #[cfg(test)]
    fn url(&self) -> String {
        format!("https://www.youtube.com/watch?v={}", self.video_id)
    }
}

/// One `videos.list` item as an episode.
///
/// The same snippet fields the playlist listing carries, so a video nobody has
/// listed costs the ONE unit `videos.list` charges and gives an analysis the same
/// text a listed episode already had on disk.
pub fn parse_search_item(item: &serde_json::Value, expected_id: &str) -> YoutubeEpisode {
    let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
    let video_id = text_at(item, &["id"]).filter(|id| valid_video_id(id)).unwrap_or(expected_id);
    YoutubeEpisode {
        video_id: video_id.to_string(),
        title: text_at(snippet, &["title"]).unwrap_or("(untitled)").to_string(),
        description: text_at(snippet, &["description"]).unwrap_or("").to_string(),
        published_ms: text_at(snippet, &["publishedAt"]).map(iso_ms).unwrap_or(0),
        thumbnail_url: thumbnail(snippet),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeEpisodes {
    pub channel_id: String,
    pub title: String,
    pub videos: Vec<YoutubeEpisode>,
    pub fetched_ms: i64,
    pub next_page_token: Option<String>,
    pub note: Option<String>,
}

/// One timestamped section. `start_ms` comes from the DESCRIPTION, never from a
/// model — a made-up timestamp is a link that plays the wrong minute.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct EpisodeSegment {
    pub start_ms: i64,
    pub title: String,
}

impl Default for EpisodeSegment {
    fn default() -> Self {
        Self { start_ms: 0, title: String::new() }
    }
}

/// What one episode is about, kept per video.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeEpisodeAnalysis {
    pub video_id: String,
    pub title: String,
    pub summary: String,
    pub topics: Vec<String>,
    pub segments: Vec<EpisodeSegment>,
    /// `description` when the creator wrote chapters, `none` when they did not —
    /// the page says which, because "no segments" is a fact about the source.
    pub segment_source: String,
    pub at_ms: i64,
    pub model: Option<String>,
    pub note: Option<String>,
    /// `audio` when the model read the episode's own spoken words (transcribed
    /// here from a sound track fetched by the external downloader), `none` when
    /// it read only the creator's description. The page says which, because a
    /// summary of a description and a summary of what was SAID are different
    /// claims and must never look alike.
    pub transcript_source: String,
    pub transcript_chars: u32,
    pub transcript_words: u32,
    /// The description this answer was written from. A creator who edits the
    /// text gets a new answer; the hash is what makes that a re-ask.
    pub description_hash: String,
}

impl Default for YoutubeEpisodeAnalysis {
    fn default() -> Self {
        Self {
            video_id: String::new(),
            title: String::new(),
            summary: String::new(),
            topics: Vec::new(),
            segments: Vec::new(),
            segment_source: "none".into(),
            at_ms: 0,
            model: None,
            note: None,
            transcript_source: "none".into(),
            transcript_chars: 0,
            transcript_words: 0,
            description_hash: String::new(),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct EpisodeCache {
    /// channel id -> the playlist its uploads live in.
    #[serde(default)]
    uploads: std::collections::BTreeMap<String, CachedUploads>,
    /// `channel|token` -> one page, so a Load-more press is free the second time.
    #[serde(default)]
    pages: std::collections::BTreeMap<String, CachedPage>,
    /// video id -> the snippet, so an analysis of a listed episode is free.
    #[serde(default)]
    snippets: std::collections::BTreeMap<String, CachedSnippet>,
}

#[derive(Serialize, Deserialize)]
struct CachedUploads {
    at_ms: i64,
    playlist_id: String,
}

#[derive(Serialize, Deserialize)]
struct CachedPage {
    at_ms: i64,
    feed: YoutubeEpisodes,
}

#[derive(Serialize, Deserialize)]
struct CachedSnippet {
    at_ms: i64,
    episode: YoutubeEpisode,
}

fn episode_cache_path(app_data: &Path) -> PathBuf {
    app_data.join("youtube-episodes.json")
}

fn read_episode_cache(app_data: &Path) -> EpisodeCache {
    std::fs::read_to_string(episode_cache_path(app_data))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_episode_cache(app_data: &Path, cache: &EpisodeCache) {
    let Ok(text) = serde_json::to_string(cache) else { return };
    let path = episode_cache_path(app_data);
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

fn analysis_dir(app_data: &Path) -> PathBuf {
    app_data.join("youtube-analysis")
}

/// A video id becomes a FILE NAME here, so its shape is checked rather than
/// trusted: an id out of a payload must not be able to walk out of the directory.
fn valid_video_id(id: &str) -> bool {
    // YouTube ids are 11 characters (`dQw4w9WgXcQ`); the floor is 8 so a short
    // stub or a bare word cannot become a file name.
    let len = id.chars().count();
    (8..=20).contains(&len) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn valid_channel_id(id: &str) -> bool {
    let len = id.chars().count();
    (2..=64).contains(&len) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// `2026-11-18T07:00:00Z` → epoch ms.
///
/// A YouTube stamp is always UTC. A stamp that does not parse is ZERO — a row
/// with no date is honest, while a row dated by the local clock is not.
fn iso_ms(stamp: &str) -> i64 {
    let bytes = stamp.as_bytes();
    if bytes.len() < 19 {
        return 0;
    }
    let number = |from: usize, to: usize| -> Option<i64> {
        let slice = std::str::from_utf8(&bytes[from..to]).ok()?;
        slice.parse::<i64>().ok()
    };
    let (Some(year), Some(month), Some(day)) = (number(0, 4), number(5, 7), number(8, 10)) else {
        return 0;
    };
    let (Some(hour), Some(minute), Some(second)) = (number(11, 13), number(14, 16), number(17, 19))
    else {
        return 0;
    };
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return 0;
    }
    let days = days_from_civil(year, month, day);
    ((days * 86_400) + hour * 3_600 + minute * 60 + second) * 1_000
}

/// Howard Hinnant's civil-date arithmetic, so no calendar crate is needed for a
/// number the page only formats.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let shifted_month = (month + 9) % 12;
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    let day_of_era =
        year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn description_hash(description: &str) -> String {
    // FNV-1a over the trimmed text: the comparison only has to notice an edit.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in description.trim().as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// `0:00` / `00:12:34` at the start of a line, with the title after a separator.
///
/// Description chapters are the one part of a YouTube episode's structure the API
/// publishes, and they are written by the creator — so they are parsed rather
/// than asked for. A line that carries no stamp is prose, and prose is not a
/// section.
pub fn parse_chapters(description: &str) -> Vec<EpisodeSegment> {
    let mut out: Vec<EpisodeSegment> = Vec::new();
    for raw in description.lines() {
        let line = raw.trim().trim_start_matches(['-', '*', '•']).trim();
        let mut parts = line.splitn(2, |c: char| c.is_whitespace() || c == '-' || c == '–' || c == '—' || c == '|');
        let stamp = parts.next().unwrap_or("").trim();
        let rest = parts.next().unwrap_or("").trim_start_matches(['-', '–', '—', '|', ':', ' ']).trim();
        if stamp.is_empty() || rest.is_empty() {
            continue;
        }
        let Some(start_ms) = clock_ms(stamp) else { continue };
        // A title that is only punctuation or digits is not a section name.
        let title: String = rest
            .trim_end_matches(['-', '–', '—', '|'])
            .trim()
            .chars()
            .take(120)
            .collect();
        if title.chars().filter(|c| c.is_alphanumeric()).count() < 2 {
            continue;
        }
        out.push(EpisodeSegment { start_ms, title });
    }
    out.sort_by_key(|segment| segment.start_ms);
    out.dedup_by_key(|segment| segment.start_ms);
    out.truncate(MAX_SEGMENTS);
    out
}

/// `M:SS` / `H:MM:SS`, digits and colons only. Anything else is not a stamp.
fn clock_ms(stamp: &str) -> Option<i64> {
    let stamp = stamp.trim();
    if stamp.is_empty() || !stamp.chars().all(|c| c.is_ascii_digit() || c == ':') {
        return None;
    }
    let parts: Vec<&str> = stamp.split(':').collect();
    if !(2..=3).contains(&parts.len()) {
        return None;
    }
    let seconds = parts.last()?.parse::<i64>().ok()?;
    let minutes = parts.get(parts.len() - 2)?.parse::<i64>().ok()?;
    let hours = if parts.len() == 3 { parts[0].parse::<i64>().ok()? } else { 0 };
    if seconds > 59 || minutes > 59 || hours > 23 {
        return None;
    }
    Some(((hours * 3_600) + (minutes * 60) + seconds) * 1_000)
}

/// `playlistItems.list` as the page draws it: one row per video, in the playlist's
/// own order (newest first, which is how YouTube keeps an uploads playlist).
pub fn parse_episodes(body: &serde_json::Value) -> Vec<YoutubeEpisode> {
    let Some(items) = body.get("items").and_then(|i| i.as_array()) else {
        return Vec::new();
    };
    let mut out: Vec<YoutubeEpisode> = Vec::new();
    for item in items {
        let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
        let id = text_at(snippet, &["resourceId", "videoId"])
            .or_else(|| text_at(snippet, &["videoId"]))
            .filter(|id| valid_video_id(id));
        let Some(id) = id else { continue };
        if out.iter().any(|row| row.video_id == id) {
            continue;
        }
        out.push(YoutubeEpisode {
            video_id: id.to_string(),
            title: text_at(snippet, &["title"]).unwrap_or("(untitled)").to_string(),
            description: text_at(snippet, &["description"]).unwrap_or("").to_string(),
            published_ms: text_at(snippet, &["publishedAt"]).map(iso_ms).unwrap_or(0),
            thumbnail_url: thumbnail(snippet),
        });
    }
    out
}

fn episodes_url(playlist_id: &str, page_token: Option<&str>) -> String {
    let mut url = format!(
        "{API}/playlistItems?part=snippet,contentDetails&maxResults=50&playlistId={}",
        urlencode(playlist_id)
    );
    if let Some(token) = page_token.map(str::trim).filter(|t| !t.is_empty()) {
        url.push_str("&pageToken=");
        url.push_str(&urlencode(token));
    }
    url
}

fn channels_url(channel_id: &str) -> String {
    format!(
        "{API}/channels?part=contentDetails&id={}",
        urlencode(channel_id)
    )
}

fn video_url(video_id: &str) -> String {
    format!("{API}/videos?part=snippet&id={}", urlencode(video_id))
}

/// The playlist a channel's uploads live in. ONE unit, kept a week.
async fn uploads_playlist(
    store: &Store,
    app_data: &Path,
    channel_id: &str,
    refresh: bool,
) -> Result<String, String> {
    if !refresh {
        if let Some(kept) = read_episode_cache(app_data).uploads.get(channel_id) {
            let age = now_ms() - kept.at_ms;
            if (0..UPLOADS_TTL_MS).contains(&age) && !kept.playlist_id.is_empty() {
                return Ok(kept.playlist_id.clone());
            }
        }
    }
    let body = get_with_key(store, app_data, channels_url(channel_id)).await?;
    note_units(app_data, READ_UNITS, 0);
    let playlist_id = body
        .get("items")
        .and_then(|items| items.as_array())
        .and_then(|items| items.first())
        .and_then(|item| text_at(item, &["contentDetails", "relatedPlaylists", "uploads"]))
        .map(str::to_string)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            "YouTube does not name an uploads playlist for that channel — it may have no public uploads.".to_string()
        })?;
    let mut cache = read_episode_cache(app_data);
    cache.uploads.insert(
        channel_id.to_string(),
        CachedUploads { at_ms: now_ms(), playlist_id: playlist_id.clone() },
    );
    write_episode_cache(app_data, &cache);
    Ok(playlist_id)
}

/// One page of a channel's uploads: 1 unit when it must ask, nothing inside the
/// day. The `snippet` is kept per video too, so the analysis of a listed episode
/// costs nothing.
pub async fn episodes(
    store: &Store,
    app_data: &Path,
    channel_id: &str,
    title: &str,
    refresh: bool,
    page_token: Option<&str>,
) -> Result<YoutubeEpisodes, String> {
    let channel_id = channel_id.trim();
    if !valid_channel_id(channel_id) {
        return Err("Pick a channel first — its id looks like UC… and nothing else will list one."
            .to_string());
    }
    let page_token = page_token.map(str::trim).filter(|t| !t.is_empty());
    // One cache row per PAGE, exactly like the category browse: keyed by the
    // channel alone, Load-more would redraw the page already on screen.
    let cache_key = format!("{}|{}", channel_id, page_token.unwrap_or(""));
    if !refresh {
        if let Some(kept) = read_episode_cache(app_data).pages.get(&cache_key) {
            let age = now_ms() - kept.at_ms;
            if (0..EPISODE_TTL_MS).contains(&age) {
                return Ok(kept.feed.clone());
            }
        }
    }
    let playlist_id = uploads_playlist(store, app_data, channel_id, refresh).await?;
    let body = get_with_key(store, app_data, episodes_url(&playlist_id, page_token)).await?;
    note_units(app_data, READ_UNITS, 0);
    let videos = parse_episodes(&body);
    if videos.is_empty() && page_token.is_some() {
        // A deeper page that carries nothing is the end of the list, not a fault.
    }
    let note = if videos.is_empty() {
        Some("This channel's uploads playlist answered no videos — a channel with no public uploads, or the last page.".to_string())
    } else {
        None
    };
    let feed = YoutubeEpisodes {
        channel_id: channel_id.to_string(),
        title: title.trim().to_string(),
        videos,
        fetched_ms: now_ms(),
        next_page_token: text_at(&body, &["nextPageToken"]).map(str::to_string),
        note,
    };
    let mut cache = read_episode_cache(app_data);
    for episode in &feed.videos {
        cache.snippets.insert(
            episode.video_id.clone(),
            CachedSnippet { at_ms: now_ms(), episode: episode.clone() },
        );
    }
    cache
        .pages
        .insert(cache_key.clone(), CachedPage { at_ms: now_ms(), feed: feed.clone() });
    while cache.pages.len() > MAX_CACHED_PAGES {
        let Some(oldest) = cache.pages.keys().next().cloned() else { break };
        if oldest == cache_key {
            break;
        }
        cache.pages.remove(&oldest);
    }
    write_episode_cache(app_data, &cache);
    Ok(feed)
}

/// One video's own snippet. A listing this box already made is the free source;
/// only a video nobody has listed costs the one unit `videos.list` charges.
async fn snippet_for(
    store: &Store,
    app_data: &Path,
    video_id: &str,
    refresh: bool,
) -> Result<YoutubeEpisode, String> {
    if !refresh {
        if let Some(kept) = read_episode_cache(app_data).snippets.get(video_id) {
            let age = now_ms() - kept.at_ms;
            if (0..SNIPPET_TTL_MS).contains(&age) {
                return Ok(kept.episode.clone());
            }
        }
    }
    let body = get_with_key(store, app_data, video_url(video_id)).await?;
    note_units(app_data, READ_UNITS, 0);
    let episode = body
        .get("items")
        .and_then(|items| items.as_array())
        .and_then(|items| items.first())
        .map(|item| parse_search_item(item, video_id));
    let Some(episode) = episode else {
        return Err("YouTube has no video with that id — it may have been removed.".to_string());
    };
    let mut cache = read_episode_cache(app_data);
    cache.snippets.insert(
        video_id.to_string(),
        CachedSnippet { at_ms: now_ms(), episode: episode.clone() },
    );
    write_episode_cache(app_data, &cache);
    Ok(episode)
}

const EPISODE_SYSTEM: &str = "You are reading a YouTube episode's own published text: its title, its channel, its date, and the description the creator wrote. Say what the episode is ABOUT and list its topics.\n\
Answer with ONE JSON object and nothing else, in this shape: {\"summary\": \"...\", \"topics\": [\"...\"]}.\n\
Rules: the description is all you have. Never claim to have watched it, and never describe scenes, guests, demonstrations or timings it does not name. If the description says almost nothing, say exactly that in one sentence and give only the topics the title supports. Topics are short noun phrases (two to five words), at most eight, no duplicates, no numbering.";

/// The prompt an episode is analysed with: what the creator wrote, cut to a size
/// a small model can carry, plus the fact that this is a DESCRIPTION rather than
/// a transcript — a model told only "summarise this" writes a scene list.
fn episode_prompt(episode: &YoutubeEpisode, channel: &str) -> String {
    let description: String = episode.description.chars().take(MAX_DESCRIPTION_CHARS).collect();
    let date = if episode.published_ms > 0 {
        format!("published {} (epoch ms)", episode.published_ms)
    } else {
        "publish date unknown".to_string()
    };
    format!(
        "Title: {}\nChannel: {}\n{}\n\nDescription (written by the creator):\n{}",
        episode.title,
        if channel.trim().is_empty() { "unknown" } else { channel.trim() },
        date,
        if description.trim().is_empty() {
            "(the description is empty)"
        } else {
            description.trim()
        }
    )
}

/// Strip a thinking block and find the JSON object a model answered with.
fn json_object(raw: &str) -> Option<serde_json::Value> {
    let mut text = raw.trim().to_string();
    if let Some(start) = text.to_ascii_lowercase().find("<think") {
        if let Some(end) = text.to_ascii_lowercase().find("</think>") {
            text = text[end + "</think>".len()..].to_string();
        } else if start == 0 {
            text = String::new();
        }
    }
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str(&text[start..=end]).ok()
}

/// The model's reply, folded onto the two things the page draws.
pub fn parse_analysis_reply(raw: &str) -> Result<(String, Vec<String>), String> {
    let root = json_object(raw)
        .ok_or_else(|| "the model answered prose, not a JSON object".to_string())?;
    let summary = text_at(&root, &["summary"])
        .or_else(|| text_at(&root, &["description"]))
        .or_else(|| text_at(&root, &["about"]))
        .unwrap_or("")
        .trim()
        .to_string();
    if summary.is_empty() {
        return Err("the model's answer carried no summary".to_string());
    }
    let mut topics: Vec<String> = Vec::new();
    match root.get("topics").or_else(|| root.get("keywords")) {
        Some(serde_json::Value::Array(rows)) => {
            for row in rows {
                let text = match row {
                    serde_json::Value::String(text) => text.clone(),
                    other => text_at(other, &["name"])
                        .or_else(|| text_at(other, &["topic"]))
                        .unwrap_or("")
                        .to_string(),
                };
                push_topic(&mut topics, &text);
            }
        }
        Some(serde_json::Value::String(text)) => {
            for part in text.split(',') {
                push_topic(&mut topics, part);
            }
        }
        _ => {}
    }
    Ok((summary.chars().take(1_200).collect(), topics))
}

fn push_topic(topics: &mut Vec<String>, text: &str) {
    let clean = text.trim().trim_matches(['"', '\'', '.', '-', '•']).trim();
    if clean.len() < 3 || clean.len() > 60 {
        return;
    }
    if topics.iter().any(|kept| kept.eq_ignore_ascii_case(clean)) {
        return;
    }
    if topics.len() < MAX_TOPICS {
        topics.push(clean.to_string());
    }
}

fn analysis_path(app_data: &Path, video_id: &str) -> PathBuf {
    analysis_dir(app_data).join(format!("{video_id}.json"))
}

/// A stored answer, when there is one. `None` is "not analysed yet" and never an
/// error: the page draws that as the press it offers.
pub fn analysis(app_data: &Path, video_id: &str) -> Option<YoutubeEpisodeAnalysis> {
    if !valid_video_id(video_id) {
        return None;
    }
    let text = std::fs::read_to_string(analysis_path(app_data, video_id)).ok()?;
    serde_json::from_str(&text).ok()
}

fn store_analysis(app_data: &Path, answer: &YoutubeEpisodeAnalysis) {
    let dir = analysis_dir(app_data);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(text) = serde_json::to_string_pretty(answer) else { return };
    let path = analysis_path(app_data, &answer.video_id);
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// What the description established, with no model involved.
fn description_answer(
    episode: &YoutubeEpisode,
    channel: &str,
    description_hash: String,
) -> YoutubeEpisodeAnalysis {
    let segments = parse_chapters(&episode.description);
    let segment_source = if segments.is_empty() { "none" } else { "description" };
    YoutubeEpisodeAnalysis {
        video_id: episode.video_id.clone(),
        title: episode.title.clone(),
        summary: String::new(),
        topics: Vec::new(),
        segments,
        segment_source: segment_source.into(),
        at_ms: now_ms(),
        model: None,
        note: Some(format!(
            "Written from the description this box already holds{}.",
            if channel.trim().is_empty() { String::new() } else { format!(" for {channel}") }
        )),
        transcript_source: "none".into(),
        transcript_chars: 0,
        transcript_words: 0,
        description_hash,
    }
}

/// Analyse one episode: the creator's chapters, then a model's summary and
/// topics. A press is what spends a model turn, and `force` is "ask again" — an
/// answer whose description still matches is served from disk.
pub async fn analyse_episode(
    store: &Store,
    app_data: &Path,
    video_id: &str,
    channel: &str,
    force: bool,
) -> Result<YoutubeEpisodeAnalysis, String> {
    let video_id = video_id.trim();
    if !valid_video_id(video_id) {
        return Err("That is not a YouTube video id.".to_string());
    }
    let episode = snippet_for(store, app_data, video_id, force).await?;
    let hash = description_hash(&episode.description);
    // A transcript this box already holds is the BETTER source, and it is free
    // once made: a press that spent twenty minutes on the audio must not be
    // answered from the description because the page was reopened.
    let transcript = transcript_text(app_data, video_id);
    if !force {
        if let Some(kept) = analysis(app_data, video_id) {
            // The same description is the same question, so the answer stands —
            // including one written by the rules with no model at all. A
            // transcript that arrived SINCE the stored answer is a new question
            // and re-asks, or the page would keep showing a description-only
            // summary beside a finished transcript.
            if kept.description_hash == hash
                && !kept.summary.trim().is_empty()
                && (transcript.is_none() || kept.transcript_source != "none")
            {
                return Ok(kept);
            }
        }
    }
    let mut answer = description_answer(&episode, channel, hash);
    if let Some(text) = transcript.as_deref() {
        answer.transcript_source = "audio".into();
        answer.transcript_chars = text.chars().count() as u32;
        answer.transcript_words = text.split_whitespace().count() as u32;
    }
    let spoken = answer.transcript_source == "audio";
    // Chapter-only is a legitimate answer for a description with timestamps but
    // nothing to summarise; the model is what supplies the prose, and a model
    // that cannot answer must not cost the segments this box just parsed.
    let model = crate::ollama::model_for("analysis");
    let (system, prompt) = match transcript.as_deref() {
        Some(text) => (TRANSCRIPT_SYSTEM, transcript_prompt(&episode, channel, text)),
        None => (EPISODE_SYSTEM, episode_prompt(&episode, channel)),
    };
    match crate::ollama::chat_json(system, &prompt, Some(&model)) {
        Ok(raw) => match parse_analysis_reply(&raw) {
            Ok((summary, topics)) => {
                answer.summary = summary;
                answer.topics = topics;
                answer.model = Some(model);
                answer.note = Some(match (spoken, answer.segment_source.as_str()) {
                    (true, "description") => format!(
                        "The summary and topics are a local model's reading of the episode's own \
                         spoken audio ({} words, transcribed on this machine); the sections are the \
                         {} chapter timestamp(s) the creator wrote.",
                        answer.transcript_words,
                        answer.segments.len()
                    ),
                    (true, _) => format!(
                        "The summary and topics are a local model's reading of the episode's own \
                         spoken audio ({} words, transcribed on this machine). The description carries \
                         no chapter timestamps, so there are no sections to jump to.",
                        answer.transcript_words
                    ),
                    (false, "description") => format!(
                        "The sections are the chapter timestamps the creator wrote ({} of them); \
                         the summary and topics are a local model's reading of the description.",
                        answer.segments.len()
                    ),
                    (false, _) => "The description has no chapter timestamps, so there are no sections to \
                          jump to — YouTube's API publishes no transcript. The summary and topics \
                          are a local model's reading of the description."
                        .to_string(),
                });
            }
            Err(error) => {
                answer.note = Some(format!(
                    "The model's answer could not be read ({}), so this is what the description itself \
                     says{}. Press Analyse again to ask the model once more.",
                    error,
                    if answer.segments.is_empty() {
                        String::new()
                    } else {
                        format!(", with the creator's {} section(s)", answer.segments.len())
                    }
                ));
            }
        },
        Err(error) => {
            answer.note = Some(format!(
                "No local model answered ({}), so this is what the description itself says{}.",
                error,
                if answer.segments.is_empty() {
                    String::new()
                } else {
                    format!(", with the creator's {} section(s)", answer.segments.len())
                }
            ));
        }
    }
    // A summary is still required of the record as a whole: with no model and no
    // description, there is nothing to keep.
    if answer.summary.trim().is_empty() {
        let seed = match transcript.as_deref() {
            Some(text) if !text.trim().is_empty() => speech_excerpt(text, 600),
            _ if episode.description.trim().is_empty() => episode.title.clone(),
            _ => episode.description.trim().chars().take(600).collect(),
        };
        answer.summary = seed;
        if answer.model.is_none() && answer.note.is_none() {
            answer.note = Some("Written from the description this box already holds.".to_string());
        }
    }
    store_analysis(app_data, &answer);
    Ok(answer)
}

#[cfg(test)]
mod episode_tests {
    use super::*;

    #[test]
    fn a_page_is_asked_for_by_its_own_token() {
        let first = episodes_url("UU123", None);
        assert!(first.contains("playlistId=UU123"));
        assert!(!first.contains("pageToken"), "the first page names no token: {first}");
        assert!(!episodes_url("UU123", Some("  ")).contains("pageToken"));
        assert!(episodes_url("UU123", Some("CDIQAA")).contains("pageToken=CDIQAA"));
    }

    #[test]
    fn a_playlist_answer_is_one_row_per_video_in_its_own_order() {
        let body = serde_json::json!({"items": [
            {"snippet": {"resourceId": {"videoId": "abc123XYZ"}, "title": "Second", "description": "D2",
                "publishedAt": "2026-11-18T07:00:00Z", "thumbnails": {"high": {"url": "https://i/2.jpg"}}}},
            {"snippet": {"resourceId": {"videoId": "def456UVW"}, "title": "First", "description": "",
                "publishedAt": "2026-11-17T07:00:00Z"}},
            // The same video again is one row, not two.
            {"snippet": {"resourceId": {"videoId": "abc123XYZ"}, "title": "Second again"}},
            // An item with no id is a deleted private video stub.
            {"snippet": {"title": "Gone"}}
        ]});
        let out = parse_episodes(&body);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].video_id, "abc123XYZ");
        assert_eq!(out[0].title, "Second");
        assert_eq!(out[0].thumbnail_url.as_deref(), Some("https://i/2.jpg"));
        assert_eq!(out[0].url(), "https://www.youtube.com/watch?v=abc123XYZ");
        assert_eq!(out[1].description, "");
    }

    #[test]
    fn the_creators_chapters_are_the_sections_and_prose_is_not() {
        let description = "A conversation about trucks.\n\
            00:00 Cold open\n\
            - 3:12 The 6.2 V8\n\
            1:02:09 What it costs\n\
            * 12:34\n\
            No stamp on this line\n";
        let out = parse_chapters(description);
        assert_eq!(out.len(), 3, "a stamp with no title is not a section: {out:?}");
        assert_eq!(out[0].start_ms, 0);
        assert_eq!(out[0].title, "Cold open");
        assert_eq!(out[1].start_ms, 192_000);
        assert_eq!(out[1].title, "The 6.2 V8");
        assert_eq!(out[2].start_ms, 3_729_000);
        // Sorted, so a creator who writes them out of order still yields a list
        // that can be stepped through.
        let unordered = parse_chapters("5:00 Later\n1:00 Earlier\n");
        assert_eq!(unordered[0].start_ms, 60_000);
        assert_eq!(unordered[1].start_ms, 300_000);
        assert!(parse_chapters("").is_empty());
        assert!(parse_chapters("9:99 not a clock").is_empty(), "seconds over 59 are not a stamp");
    }

    #[test]
    fn an_iso_stamp_is_utc_and_an_unreadable_one_is_zero() {
        // Asserted as DIFFERENCES from the epoch rather than as a magic date: the
        // point is the calendar arithmetic, and a hand-computed stamp for a real
        // day is a number this test would only be repeating back to itself.
        assert_eq!(iso_ms("1970-01-01T00:00:00Z"), 0);
        assert_eq!(iso_ms("1970-01-02T00:00:00Z"), 86_400_000);
        assert_eq!(iso_ms("1970-01-01T01:02:03Z"), 3_723_000);
        // A fractional part does not change the second, and a leap day exists.
        assert_eq!(iso_ms("1970-01-02T00:00:00.000Z"), 86_400_000);
        assert_eq!(iso_ms("1972-03-01T00:00:00Z") - iso_ms("1972-02-28T00:00:00Z"), 2 * 86_400_000);
        assert_eq!(iso_ms(""), 0);
        assert_eq!(iso_ms("yesterday"), 0);
        assert_eq!(iso_ms("2026-13-01T00:00:00Z"), 0);
    }

    #[test]
    fn the_models_answer_is_read_in_either_shape_a_model_writes() {
        let (summary, topics) =
            parse_analysis_reply(r#"{"summary": "A tour of the shop.", "topics": ["shop tour", "Shop Tour", " welding "]}"#)
                .unwrap();
        assert_eq!(summary, "A tour of the shop.");
        assert_eq!(topics, vec!["shop tour".to_string(), "welding".to_string()]);

        // A fenced answer and a thinking block are still a JSON object.
        let (summary, topics) = parse_analysis_reply(
            "```json\n{\"summary\": \"Trucks.\", \"topics\": \"trucks, towing, diesel\"}\n```",
        )
        .unwrap();
        assert_eq!(summary, "Trucks.");
        assert_eq!(topics.len(), 3);

        // No summary is a failure rather than an empty card.
        assert!(parse_analysis_reply(r#"{"topics": ["trucks"]}"#).is_err());
        assert!(parse_analysis_reply("I think it is about trucks.").is_err());
    }

    #[test]
    fn a_video_id_that_could_walk_out_of_the_directory_is_refused() {
        assert!(valid_video_id("dQw4w9WgXcQ"));
        assert!(valid_video_id("abc-_12345"));
        assert!(!valid_video_id("../../etc/passwd"));
        assert!(!valid_video_id("short"));
        assert!(!valid_video_id(""));
        assert!(!valid_video_id("has space 1"));
        assert!(valid_channel_id("UC1234567890"));
        assert!(!valid_channel_id("../"));
    }

    #[test]
    fn an_analysis_is_kept_and_read_back_with_the_description_it_came_from() {
        let dir = std::env::temp_dir().join(format!("yt-analysis-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let episode = YoutubeEpisode {
            video_id: "abc123XYZ".into(),
            title: "Shop tour".into(),
            description: "0:00 Intro\n2:30 The lift\n".into(),
            published_ms: 1,
            thumbnail_url: None,
        };
        let answer = description_answer(&episode, "Alpha", description_hash(&episode.description));
        store_analysis(&dir, &answer);
        let back = analysis(&dir, "abc123XYZ").expect("the answer reads back");
        assert_eq!(back.title, "Shop tour");
        assert_eq!(back.segment_source, "description");
        assert_eq!(back.segments.len(), 2);
        assert_eq!(back.segments[1].start_ms, 150_000);
        assert_eq!(back.description_hash, description_hash(&episode.description));
        // An id that is not one is simply not there.
        assert!(analysis(&dir, "../escape").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
