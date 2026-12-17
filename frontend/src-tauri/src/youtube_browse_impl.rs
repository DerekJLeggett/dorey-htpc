// ---- Browse & subscribe: YouTube's own categories, kept on disk ------------
//
// `videoCategories.list` is 1 quota unit and one category browse is a
// `search.list` at 100, so both answers are cached: categories for a week, each
// category's channels for a day. Pressing the same pill twice spends nothing
// the second time. Included from `youtube.rs` (include!), so it shares the
// module's key handling and parsers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct YoutubeCategory {
    pub id: String,
    pub title: String,
}

/// One channel in a browse answer.
///
/// `rename_all = "camelCase"` is load-bearing, not style: the page reads
/// `channelId` and `thumbnailUrl`, and the first build of this struct sent
/// snake_case — so every card in the grid fell back to its letter (no pictures
/// at all, which is the whole point of the grid) and a Follow had no id to
/// write. Found by LOOKING at the page, not by a test: the page mock agreed with
/// itself in camelCase while the wire spoke snake_case (bench 2026-11-18). The
/// aliases keep a cache written by that build readable instead of spending a
/// 100-unit press to refetch it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseChannel {
    #[serde(alias = "channel_id")]
    pub channel_id: String,
    pub title: String,
    #[serde(alias = "thumbnail_url")]
    pub thumbnail_url: Option<String>,
    /// Up to two titles from the answer: what the channel is shown FOR.
    pub videos: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YoutubeBrowse {
    #[serde(alias = "category_id")]
    pub category_id: String,
    pub title: String,
    pub channels: Vec<BrowseChannel>,
    #[serde(alias = "fetched_ms")]
    pub fetched_ms: i64,
    pub note: Option<String>,
    /// YouTube's own `nextPageToken`, when this page was not the last one.
    ///
    /// The page draws its Load-more press from THIS rather than counting the
    /// rows it holds: a category whose answer happens to be short is not a
    /// category with nothing behind it, and a button that guesses is a button
    /// that either lies or spends a search asking for a page that does not exist.
    pub next_page_token: Option<String>,
}

const CATEGORIES_TTL_MS: i64 = 7 * 24 * 3_600_000;
const BROWSE_TTL_MS: i64 = 24 * 3_600_000;
const MAX_BROWSE_CHANNELS: usize = 24;
const MAX_CACHED_FEEDS: usize = 24;

#[derive(Default, Serialize, Deserialize)]
struct BrowseCache {
    #[serde(default)]
    categories: Option<CachedCategories>,
    #[serde(default)]
    feeds: std::collections::BTreeMap<String, CachedFeed>,
}

#[derive(Serialize, Deserialize)]
struct CachedCategories {
    at_ms: i64,
    items: Vec<YoutubeCategory>,
}

#[derive(Serialize, Deserialize)]
struct CachedFeed {
    at_ms: i64,
    feed: YoutubeBrowse,
}

fn browse_cache_path(app_data: &Path) -> PathBuf {
    app_data.join("youtube-browse.json")
}

/// A missing or corrupt cache reads as EMPTY: paying for one answer is not a
/// broken page.
fn read_browse_cache(app_data: &Path) -> BrowseCache {
    std::fs::read_to_string(browse_cache_path(app_data))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write_browse_cache(app_data: &Path, cache: &BrowseCache) {
    let Ok(text) = serde_json::to_string(cache) else { return };
    let path = browse_cache_path(app_data);
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

/// `videoCategories.list` as pills. `assignable: false` is a category a video
/// cannot be filed under, so it is dropped rather than offered as a pill that
/// can answer nothing.
pub fn parse_categories(body: &serde_json::Value) -> Vec<YoutubeCategory> {
    body.get("items")
        .and_then(|i| i.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
                    if snippet.get("assignable").and_then(|v| v.as_bool()) == Some(false) {
                        return None;
                    }
                    Some(YoutubeCategory {
                        id: text_at(item, &["id"])?.to_string(),
                        title: text_at(snippet, &["title"]).unwrap_or("").to_string(),
                    })
                })
                .filter(|c| !c.id.is_empty() && !c.title.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// A browse answer grouped by CHANNEL, in YouTube's own order (a first-to-last
/// scan, so the ranking survives the grouping).
pub fn parse_browse(body: &serde_json::Value) -> Vec<BrowseChannel> {
    let mut out: Vec<BrowseChannel> = Vec::new();
    let Some(items) = body.get("items").and_then(|i| i.as_array()) else {
        return out;
    };
    for item in items {
        let snippet = item.get("snippet").unwrap_or(&serde_json::Value::Null);
        let Some(channel_id) = text_at(snippet, &["channelId"]) else {
            continue;
        };
        if channel_id.is_empty() {
            continue;
        }
        let title = text_at(snippet, &["channelTitle"]).unwrap_or(channel_id).to_string();
        let video = text_at(snippet, &["title"]).unwrap_or("").to_string();
        let cover = thumbnail(snippet);
        if let Some(found) = out.iter_mut().find(|row| row.channel_id == channel_id) {
            if found.thumbnail_url.is_none() {
                found.thumbnail_url = cover;
            }
            if !video.is_empty() && found.videos.len() < 2 {
                found.videos.push(video);
            }
        } else if out.len() < MAX_BROWSE_CHANNELS {
            out.push(BrowseChannel {
                channel_id: channel_id.to_string(),
                title,
                thumbnail_url: cover,
                videos: if video.is_empty() { Vec::new() } else { vec![video] },
            });
        }
    }
    out
}

async fn get_with_key(
    store: &Store,
    app_data: &Path,
    url: String,
) -> Result<serde_json::Value, String> {
    let signed_in = read_session(app_data).is_some();
    match anonymous_key(store, signed_in)? {
        Some(key) => {
            fetch_json(
                reqwest::Client::new()
                    .get(format!("{url}&key={}", urlencode(&key)))
                    .header("Accept", "application/json")
                    .timeout(TIMEOUT),
            )
            .await
        }
        None => {
            api_call(reqwest::Method::GET, url, &access_token(store, app_data).await?, None)
                .await
        }
    }
}

/// The pills: 1 unit when it must ask YouTube, nothing while the kept answer is
/// under a week old.
pub async fn categories(
    store: &Store,
    app_data: &Path,
    refresh: bool,
) -> Result<Vec<YoutubeCategory>, String> {
    if !refresh {
        if let Some(kept) = read_browse_cache(app_data).categories {
            let age = now_ms() - kept.at_ms;
            if (0..CATEGORIES_TTL_MS).contains(&age) && !kept.items.is_empty() {
                return Ok(kept.items);
            }
        }
    }
    let body = get_with_key(
        store,
        app_data,
        format!("{API}/videoCategories?part=snippet&regionCode=US"),
    )
    .await?;
    note_units(app_data, 1, 1);
    let items = parse_categories(&body);
    if items.is_empty() {
        return Err("YouTube answered no categories for this region.".to_string());
    }
    let mut cache = read_browse_cache(app_data);
    cache.categories = Some(CachedCategories { at_ms: now_ms(), items: items.clone() });
    write_browse_cache(app_data, &cache);
    Ok(items)
}

/// One category's channels: 100 units when it asks, nothing inside the day.
/// The search URL for one page of a category.
///
/// Split out so the token handling can be checked without spending a quota unit:
/// a page that silently dropped its token would answer the FIRST page for every
/// press, which reads as a grid that refuses to grow.
pub fn browse_url(category_id: &str, page_token: Option<&str>) -> String {
    // `videoEmbeddable=true` for the same reason the video search carries it:
    // these rows become channels whose videos are played in this app's own
    // frame, and a channel found only through videos its owner blocks from
    // other sites leads to a grid that cannot play anything.
    let mut url = format!(
        "{API}/search?part=snippet&type=video&videoEmbeddable=true&maxResults=50&order=relevance&videoCategoryId={}",
        urlencode(category_id)
    );
    if let Some(token) = page_token.map(str::trim).filter(|t| !t.is_empty()) {
        url.push_str("&pageToken=");
        url.push_str(&urlencode(token));
    }
    url
}

pub async fn browse(
    store: &Store,
    app_data: &Path,
    category_id: &str,
    title: &str,
    refresh: bool,
    page_token: Option<&str>,
) -> Result<YoutubeBrowse, String> {
    let category_id = category_id.trim();
    if category_id.is_empty() {
        return Err("Pick a category first — an empty category asks YouTube for nothing."
            .to_string());
    }
    let page_token = page_token.map(str::trim).filter(|t| !t.is_empty());
    // One cache row per PAGE. Keying on the category alone served the first page
    // for every press after it, so "Load more" would have redrawn what was
    // already on screen — and the old key is what tells a page apart from the
    // first page, which is why the empty token is an empty string and not a
    // second key.
    let cache_key = format!("{}|{}", category_id, page_token.unwrap_or(""));
    if !refresh {
        if let Some(kept) = read_browse_cache(app_data).feeds.get(&cache_key) {
            let age = now_ms() - kept.at_ms;
            if (0..BROWSE_TTL_MS).contains(&age) {
                return Ok(kept.feed.clone());
            }
        }
    }
    let body = get_with_key(store, app_data, browse_url(category_id, page_token)).await?;
    note_units(app_data, SEARCH_UNITS, 1);
    let channels = parse_browse(&body);
    let note = if channels.is_empty() {
        Some(format!(
            "YouTube answered no channels in {}.",
            if title.is_empty() { "that category" } else { title }
        ))
    } else {
        None
    };
    let feed = YoutubeBrowse {
        category_id: category_id.to_string(),
        title: title.to_string(),
        channels,
        fetched_ms: now_ms(),
        note,
        next_page_token: text_at(&body, &["nextPageToken"]).map(str::to_string),
    };
    let mut cache = read_browse_cache(app_data);
    cache
        .feeds
        .insert(cache_key.clone(), CachedFeed { at_ms: now_ms(), feed: feed.clone() });
    while cache.feeds.len() > MAX_CACHED_FEEDS {
        let Some(oldest) = cache.feeds.keys().next().cloned() else { break };
        if oldest == cache_key {
            break;
        }
        cache.feeds.remove(&oldest);
    }
    write_browse_cache(app_data, &cache);
    Ok(feed)
}

#[cfg(test)]
mod browse_tests {
    use super::*;

    #[test]
    fn categories_drop_the_ones_a_video_cannot_be_filed_under() {
        let body = serde_json::json!({"items": [
            {"id": "10", "snippet": {"title": "Music", "assignable": true}},
            {"id": "29", "snippet": {"title": "Nonprofits", "assignable": false}},
            {"id": "28", "snippet": {"title": "Science & Technology"}},
            {"id": "", "snippet": {"title": ""}}
        ]});
        let out = parse_categories(&body);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].id, "10");
        assert_eq!(out[1].title, "Science & Technology");
    }

    #[test]
    fn a_browse_answer_is_one_row_per_channel_in_youtube_order() {
        let body = serde_json::json!({"items": [
            {"snippet": {"title": "First", "channelId": "UC1", "channelTitle": "Alpha",
                "thumbnails": {"default": {"url": "https://i/a.jpg"}}}},
            {"snippet": {"title": "Second", "channelId": "UC2", "channelTitle": "Beta"}},
            {"snippet": {"title": "Third", "channelId": "UC1", "channelTitle": "Alpha"}},
            {"snippet": {"title": "Fourth", "channelId": "UC1", "channelTitle": "Alpha"}}
        ]});
        let out = parse_browse(&body);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].channel_id, "UC1");
        assert_eq!(out[0].videos, vec!["First".to_string(), "Third".to_string()]);
        assert_eq!(out[0].thumbnail_url.as_deref(), Some("https://i/a.jpg"));
        assert_eq!(out[1].title, "Beta");
    }

    #[test]
    fn a_page_is_asked_for_by_its_own_token() {
        let first = browse_url("10", None);
        assert!(first.contains("videoCategoryId=10"));
        // The embedding filter rides every page: a channel found only through
        // videos its owner blocks from other sites leads to a grid that can
        // play nothing.
        assert!(first.contains("videoEmbeddable=true"), "got {first}");
        assert!(browse_url("10", Some("CAoQAA")).contains("videoEmbeddable=true"));
        assert!(!first.contains("pageToken"), "the first page names no token: {first}");
        assert!(!browse_url("10", Some("   ")).contains("pageToken"), "nor does a blank one");
        let second = browse_url("10", Some("CAoQAA"));
        assert!(second.contains("pageToken=CAoQAA"), "got {second}");
    }

    #[test]
    fn a_browse_answer_speaks_the_names_the_page_reads() {
        // The page reads `channelId` / `thumbnailUrl`, so the WIRE is pinned here:
        // a page mock cannot catch this, because it always agreed with itself
        // while the shell sent `channel_id` / `thumbnail_url` and every card drew
        // its letter instead of a picture (bench 2026-11-18).
        let feed = YoutubeBrowse {
            category_id: "10".into(),
            title: "Music".into(),
            channels: vec![BrowseChannel {
                channel_id: "UC1".into(),
                title: "Alpha".into(),
                thumbnail_url: Some("https://i/a.jpg".into()),
                videos: vec!["First".into()],
            }],
            fetched_ms: 7,
            note: None,
            next_page_token: Some("CAoQAA".into()),
        };
        let wire = serde_json::to_value(&feed).unwrap();
        assert_eq!(wire["categoryId"], "10");
        assert_eq!(wire["fetchedMs"], 7);
        let row = &wire["channels"][0];
        assert_eq!(row["channelId"], "UC1");
        assert_eq!(row["thumbnailUrl"], "https://i/a.jpg");
        assert!(row.get("channel_id").is_none(), "never the snake case the page cannot read");
        assert!(row.get("thumbnail_url").is_none());
        // The Load-more press is drawn from this field, so it is the page's too.
        assert_eq!(wire["nextPageToken"], "CAoQAA");
    }

    #[test]
    fn a_cache_written_before_the_rename_still_reads_back() {
        // Spending a 100-unit press to refetch a grid that is already on disk is
        // the one cost this rename must not have.
        let old = serde_json::json!({
            "category_id": "10",
            "title": "Music",
            "channels": [{
                "channel_id": "UC1",
                "title": "Alpha",
                "thumbnail_url": "https://i/a.jpg",
                "videos": ["First"]
            }],
            "fetched_ms": 7,
            "note": null
        });
        let feed: YoutubeBrowse = serde_json::from_value(old).unwrap();
        assert_eq!(feed.category_id, "10");
        assert_eq!(feed.channels[0].channel_id, "UC1");
        assert_eq!(feed.channels[0].thumbnail_url.as_deref(), Some("https://i/a.jpg"));
    }
}
