//! Self-contained RSS/podcast catalog.
//!
//! Two snapshots ship inside the binary:
//!
//! * `resources/rss-catalog.json.gz` — the curated RSS feed list
//!   (`scripts/build-rss-catalog.mjs`): feed identity, description, logo,
//!   category and the last probe status.
//! * `resources/podcast-catalog.json.gz` — Podcast Index's recommended shows
//!   (`scripts/build-podcast-catalog.py`), joined with the weekly feed dump
//!   for title/artwork/description/category. Rows carry `kind: "podcast"`
//!   and a recommendation `popularity` rank.
//!
//! Browse & Subscribe therefore works offline and without the central API.
//! A refreshed copy of either file dropped in the app-data dir wins over the
//! bundled one (the same override pattern as the IPTV catalog).
//!
//! Subscriptions are NOT stored here — they live in the per-profile SQLite
//! store (`feed_subscriptions`). The reader fetches a feed's own URL on
//! demand; the shell's `feed_briefing` module also walks every subscription on
//! a schedule to store articles locally and categorize them by the category
//! rows below.

use std::io::Read;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::Manager;

const BUNDLED: &[u8] = include_bytes!("../resources/rss-catalog.json.gz");
const BUNDLED_PODCASTS: &[u8] = include_bytes!("../resources/podcast-catalog.json.gz");
const SNAPSHOT_FILE: &str = "rss-catalog.json.gz";
const PODCAST_SNAPSHOT_FILE: &str = "podcast-catalog.json.gz";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snapshot {
    #[serde(default)]
    pub generated: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub categories: Vec<CategoryRow>,
    #[serde(default)]
    pub feeds: Vec<FeedRow>,
}

/// One discovery category, in catalog id space (matches `feeds[].categoryId`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CategoryRow {
    pub id: i64,
    pub name: String,
}

fn default_kind() -> String {
    "feed".to_string()
}

/// One feed row, exactly the shape the feed browser consumes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedRow {
    pub id: i64,
    pub feed_url: String,
    /// Show/website URL (podcast snapshots only).
    #[serde(default)]
    pub site_url: Option<String>,
    #[serde(default)]
    pub feed_title: Option<String>,
    #[serde(default)]
    pub feed_description: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub category_id: Option<i64>,
    #[serde(default)]
    pub fetch_status: String,
    #[serde(default)]
    pub feed_language: Option<String>,
    /// Podcast author (podcast snapshots only).
    #[serde(default)]
    pub itunes_author: Option<String>,
    /// 1 when the show is marked explicit (podcast snapshots only).
    #[serde(default)]
    pub explicit: Option<i64>,
    /// "audio" | "video" | "music" — podcast snapshots only; derived at
    /// build time from the newest enclosure URL and the Music category.
    #[serde(default)]
    pub medium: Option<String>,
    #[serde(default)]
    pub feed_generator: Option<String>,
    #[serde(default)]
    pub feed_item_count: Option<i64>,
    #[serde(default)]
    pub last_fetched: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    /// "feed" (curated RSS catalog) or "podcast" (Podcast Index snapshot).
    #[serde(default = "default_kind")]
    pub kind: String,
    /// Podcast Index recommendation count (podcasts only; higher = more
    /// podroll recommendations). Used to rank discovery results.
    #[serde(default)]
    pub popularity: Option<i64>,
}

/// Loaded snapshot with O(1) id/url lookups.
pub struct Catalog {
    pub generated: String,
    pub source: String,
    categories: Vec<CategoryRow>,
    feeds: Vec<FeedRow>,
    by_id: std::collections::HashMap<i64, usize>,
    by_url: std::collections::HashMap<String, usize>,
}

impl Catalog {
    /// Build a shared lookup from raw snapshots. Crate-visible so the feed
    /// briefing module's tests can exercise category resolution against the
    /// snapshots that ship in the binary.
    pub(crate) fn from_snapshots(snaps: Vec<Snapshot>) -> Self {
        let mut generated = String::new();
        let mut sources: Vec<String> = Vec::new();
        let mut categories: Vec<CategoryRow> = Vec::new();
        let mut feeds: Vec<FeedRow> = Vec::new();
        let mut by_id = std::collections::HashMap::new();
        let mut by_url = std::collections::HashMap::new();
        let mut category_ids: std::collections::HashSet<i64> = std::collections::HashSet::new();
        // A curated feed can also be a recommended podcast (e.g. NPR shows).
        // Both rows are kept so each page sees its own kind; de-duplication
        // is per (url, kind), not global.
        let mut seen: std::collections::HashSet<(String, String)> =
            std::collections::HashSet::new();

        for snap in snaps {
            if !snap.generated.is_empty() {
                generated = snap.generated;
            }
            if !snap.source.is_empty() {
                sources.push(snap.source);
            }
            for category in snap.categories {
                if category_ids.insert(category.id) {
                    categories.push(category);
                }
            }
            for feed in snap.feeds {
                if by_id.contains_key(&feed.id)
                    || !seen.insert((feed.feed_url.clone(), feed.kind.clone()))
                {
                    continue;
                }
                let idx = feeds.len();
                by_id.insert(feed.id, idx);
                // First occurrence wins for URL lookups (the curated row).
                by_url.entry(feed.feed_url.clone()).or_insert(idx);
                feeds.push(feed);
            }
        }

        Self {
            generated,
            source: sources.join(" + "),
            categories,
            feeds,
            by_id,
            by_url,
        }
    }

    pub fn feeds(&self) -> Vec<FeedRow> {
        self.feeds.clone()
    }

    pub fn categories(&self) -> Vec<CategoryRow> {
        self.categories.clone()
    }

    /// Rows of one source ("feed" or "podcast"); `None` returns both.
    pub fn feeds_of_kind(&self, kind: Option<&str>) -> Vec<FeedRow> {
        self.feeds
            .iter()
            .filter(|feed| kind.map_or(true, |kind| feed.kind == kind))
            .cloned()
            .collect()
    }

    /// Categories referenced by one source; `None` returns every category.
    pub fn categories_for_kind(&self, kind: Option<&str>) -> Vec<CategoryRow> {
        let Some(kind) = kind else {
            return self.categories.clone();
        };
        let used: std::collections::HashSet<i64> = self
            .feeds
            .iter()
            .filter(|feed| feed.kind == kind)
            .filter_map(|feed| feed.category_id)
            .collect();
        self.categories
            .iter()
            .filter(|category| used.contains(&category.id))
            .cloned()
            .collect()
    }

    pub fn feed_by_id(&self, id: i64) -> Option<&FeedRow> {
        self.by_id.get(&id).and_then(|idx| self.feeds.get(*idx))
    }

    pub fn feed_by_url(&self, url: &str) -> Option<&FeedRow> {
        self.by_url.get(url).and_then(|idx| self.feeds.get(*idx))
    }

    /// The row of one source for a URL, even when the same URL is also listed
    /// in the other snapshot (an outlet's RSS feed that is also a recommended
    /// podcast). Podcast briefings need the PODCAST row's category: the
    /// curated row's category describes the news feed, not the show.
    pub fn feed_by_url_of_kind(&self, url: &str, kind: &str) -> Option<&FeedRow> {
        self.feeds
            .iter()
            .find(|feed| feed.feed_url == url && feed.kind == kind)
    }
}

fn cache() -> &'static Mutex<Option<Arc<Catalog>>> {
    static C: OnceLock<Mutex<Option<Arc<Catalog>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

fn snapshot_path(app: &crate::AppHandle, filename: &str) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(filename))
        .filter(|p| p.exists())
}

/// Bundled snapshot, unless a refreshed copy exists in app data.
pub fn catalog(app: &crate::AppHandle) -> Result<Arc<Catalog>, String> {
    let mut guard = cache().lock().map_err(|e| e.to_string())?;
    if let Some(existing) = guard.as_ref() {
        return Ok(existing.clone());
    }
    let feeds = parse_snapshot(&load_snapshot(app, SNAPSHOT_FILE, BUNDLED)?)?;
    let podcasts = parse_snapshot(&load_snapshot(
        app,
        PODCAST_SNAPSHOT_FILE,
        BUNDLED_PODCASTS,
    )?)?;
    let loaded = Arc::new(Catalog::from_snapshots(vec![feeds, podcasts]));
    *guard = Some(loaded.clone());
    Ok(loaded)
}

fn load_snapshot(
    app: &crate::AppHandle,
    filename: &str,
    bundled: &[u8],
) -> Result<Vec<u8>, String> {
    match snapshot_path(app, filename) {
        Some(path) => std::fs::read(&path).map_err(|e| format!("read {}: {e}", path.display())),
        None => Ok(bundled.to_vec()),
    }
}

fn parse_snapshot(bytes: &[u8]) -> Result<Snapshot, String> {
    let mut json = String::new();
    flate2::read::GzDecoder::new(bytes)
        .read_to_string(&mut json)
        .map_err(|e| format!("gunzip catalog: {e}"))?;
    serde_json::from_str(&json).map_err(|e| format!("parse catalog: {e}"))
}

#[cfg(test)]
mod tests {
    use super::{parse_snapshot, CategoryRow, FeedRow, Snapshot, BUNDLED, BUNDLED_PODCASTS};

    fn row(id: i64, url: &str, kind: &str) -> FeedRow {
        FeedRow {
            id,
            feed_url: url.into(),
            site_url: None,
            feed_title: Some(format!("Feed {id}")),
            feed_description: None,
            logo_url: None,
            category_id: Some(7),
            fetch_status: "success".into(),
            feed_language: Some("en".into()),
            itunes_author: None,
            explicit: None,
            medium: None,
            feed_generator: None,
            feed_item_count: Some(20),
            last_fetched: None,
            last_error: None,
            kind: kind.into(),
            popularity: None,
        }
    }

    #[test]
    fn bundled_catalog_parses_with_feeds_and_categories() {
        let catalog = super::Catalog::from_snapshots(vec![
            parse_snapshot(BUNDLED).expect("bundled rss catalog"),
            parse_snapshot(BUNDLED_PODCASTS).expect("bundled podcast catalog"),
        ]);
        let feeds = catalog.feeds();
        assert!(
            feeds.len() >= 300,
            "expected the full catalog, got {}",
            feeds.len()
        );
        assert!(!catalog.categories().is_empty());
        assert!(feeds.iter().all(|f| !f.feed_url.is_empty()));
        // Every category id referenced by a feed resolves in the category list.
        let ids: std::collections::HashSet<i64> =
            catalog.categories().into_iter().map(|c| c.id).collect();
        assert!(feeds
            .iter()
            .filter_map(|f| f.category_id)
            .all(|id| ids.contains(&id)));
    }

    #[test]
    fn bundled_podcast_catalog_is_recommended_and_subscribable() {
        let snap = parse_snapshot(BUNDLED_PODCASTS).expect("bundled podcast catalog");
        assert!(
            snap.feeds.len() >= 5_000,
            "expected the recommended podcast catalog, got {}",
            snap.feeds.len()
        );
        assert!(!snap.categories.is_empty());
        assert!(snap.feeds.iter().all(|f| f.kind == "podcast"));
        assert!(snap
            .feeds
            .iter()
            .all(|f| f.feed_url.starts_with("http://") || f.feed_url.starts_with("https://")));
        assert!(snap.feeds.iter().all(|f| f.popularity.is_some()));
        // Ranking is what the UI sorts by; the first row must be the most
        // recommended show in the snapshot.
        let top = snap.feeds.first().unwrap();
        assert!(snap
            .feeds
            .iter()
            .all(|f| f.popularity.unwrap() <= top.popularity.unwrap()));

        let catalog = super::Catalog::from_snapshots(vec![
            parse_snapshot(BUNDLED).expect("bundled rss catalog"),
            snap,
        ]);
        let merged = catalog.feeds();
        assert!(merged.len() >= 5_000);
        let unique: std::collections::HashSet<(&str, &str)> = merged
            .iter()
            .map(|f| (f.feed_url.as_str(), f.kind.as_str()))
            .collect();
        assert_eq!(unique.len(), merged.len(), "URLs must be unique per kind");
        let first_podcast = merged.iter().find(|f| f.kind == "podcast").unwrap();
        assert_eq!(
            catalog
                .feed_by_id(first_podcast.id)
                .map(|f| f.kind.as_str()),
            Some("podcast")
        );
    }

    #[test]
    fn kind_filters_split_the_merged_catalog() {
        let catalog = super::Catalog::from_snapshots(vec![
            Snapshot {
                generated: String::new(),
                source: String::new(),
                categories: vec![CategoryRow {
                    id: 7,
                    name: "News".into(),
                }],
                feeds: vec![row(11, "https://example.test/rss", "feed")],
            },
            Snapshot {
                generated: String::new(),
                source: String::new(),
                categories: vec![CategoryRow {
                    id: 10_001,
                    name: "Business".into(),
                }],
                feeds: vec![{
                    let mut podcast = row(1_000_000_011, "https://other.test/rss", "podcast");
                    podcast.category_id = Some(10_001);
                    podcast
                }],
            },
        ]);

        assert_eq!(catalog.feeds_of_kind(Some("feed")).len(), 1);
        assert_eq!(
            catalog.feeds_of_kind(Some("podcast"))[0].category_id,
            Some(10_001)
        );
        assert_eq!(catalog.feeds_of_kind(None).len(), 2);

        let feed_categories = catalog.categories_for_kind(Some("feed"));
        assert_eq!(feed_categories.len(), 1);
        assert_eq!(feed_categories[0].name, "News");
        let podcast_categories = catalog.categories_for_kind(Some("podcast"));
        assert_eq!(podcast_categories[0].name, "Business");
        assert_eq!(catalog.categories_for_kind(None).len(), 2);
    }

    #[test]
    fn bundled_rss_rows_default_to_kind_feed() {
        let snap = parse_snapshot(BUNDLED).expect("bundled rss catalog");
        assert!(snap.feeds.iter().all(|f| f.kind == "feed"));
    }

    #[test]
    fn catalog_looks_up_ids_and_urls() {
        let catalog = super::Catalog::from_snapshots(vec![Snapshot {
            generated: "2026-10-19T00:00:00Z".into(),
            source: "test".into(),
            categories: vec![CategoryRow {
                id: 7,
                name: "News".into(),
            }],
            feeds: vec![row(11, "https://example.test/rss", "feed")],
        }]);
        assert_eq!(
            catalog.feed_by_id(11).unwrap().feed_title.as_deref(),
            Some("Feed 11")
        );
        assert_eq!(
            catalog.feed_by_url("https://example.test/rss").unwrap().id,
            11
        );
        assert!(catalog.feed_by_id(999).is_none());
    }

    #[test]
    fn a_feed_that_is_also_a_podcast_keeps_both_rows() {
        let curated = Snapshot {
            generated: "a".into(),
            source: "curated".into(),
            categories: vec![CategoryRow {
                id: 7,
                name: "News".into(),
            }],
            feeds: vec![row(11, "https://example.test/rss", "feed")],
        };
        let podcasts = Snapshot {
            generated: "b".into(),
            source: "podcasts".into(),
            categories: vec![
                CategoryRow {
                    id: 7,
                    name: "News".into(),
                },
                CategoryRow {
                    id: 10_001,
                    name: "Business".into(),
                },
            ],
            feeds: vec![
                row(1_000_000_011, "https://example.test/rss", "podcast"),
                row(1_000_000_012, "https://other.test/rss", "podcast"),
            ],
        };
        let catalog = super::Catalog::from_snapshots(vec![curated, podcasts]);
        // Both rows survive (per-kind de-duplication), but they never appear
        // together: each page asks for one kind.
        assert_eq!(catalog.feeds().len(), 3);
        assert_eq!(catalog.feeds_of_kind(Some("feed")).len(), 1);
        assert_eq!(catalog.feeds_of_kind(Some("podcast")).len(), 2);
        assert_eq!(catalog.categories().len(), 2);
        // URL lookup resolves the curated row (first snapshot wins).
        assert_eq!(
            catalog
                .feed_by_url("https://example.test/rss")
                .unwrap()
                .kind,
            "feed"
        );
        assert_eq!(
            catalog.feed_by_url("https://other.test/rss").unwrap().kind,
            "podcast"
        );
    }

    #[test]
    fn feed_rows_serialize_camel_case_for_the_ui() {
        let value = serde_json::to_value(row(1, "https://example.test/rss", "podcast")).unwrap();
        assert_eq!(value["feedUrl"], "https://example.test/rss");
        assert_eq!(value["fetchStatus"], "success");
        assert_eq!(value["categoryId"], 7);
        assert_eq!(value["kind"], "podcast");
        assert!(value.get("feed_url").is_none());
    }
}
