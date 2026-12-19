//! Locally stored RSS articles + per-feed Ollama summaries.
//!
//! The shell fetches every subscribed feed itself (reqwest), parses RSS 2.0 /
//! Atom, and stores the items per profile by PROVIDER (the subscription) and
//! CATEGORY (the feed's catalog category; the feed's own `<category>` when it
//! is not in the catalog). A background thread refreshes on a schedule and
//! asks the local Ollama model for ONE summary per subscribed feed over that
//! feed's own newest stories (`regenerate_feed_stale`); the RSS reader shows it
//! above the feed's articles. Nothing is summarized by TOPIC any more: TV,
//! radio and podcast content is summarized on its own page, so a feed's card is
//! about that publication, never a bucket shared with other outlets.
//!
//! The topic machinery below (`TOPICS`, `classify_pending`, `regenerate_stale`,
//! the narrated briefings) is the retired home-page briefing. It is kept
//! because its stored data and commands still answer an older client, but the
//! SCHEDULER no longer runs it: the home page shows detected entities now, and
//! a model pass nobody renders is a pass that starves the machine.
//!
//! Why the shell fetches instead of the web layer: summaries must keep
//! arriving while the RSS page is closed (and on a headless LAN host), which
//! only a shell-side loop can promise. The browser parser in
//! `browser-feed-content.service.ts` still serves the reader view.
//!
//! Ollama is optional: articles are stored whether or not the model is up, and
//! the next tick catches the summaries up.

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;

use crate::rss_catalog::Catalog;
use crate::store::{
    BriefingEpisodeSource, BriefingSpan, FeedArticle, FeedDigest, FeedSummary, FeedSubscription,
    PodcastEpisode, Store,
};

/// Look-back window a briefing covers (and the home page's "today").
pub const WINDOW_HOURS: i64 = 24;
/// Podcast look-back. Articles arrive hourly, but a show publishes weekly and
/// its transcript is written when it lands; the 24 h news window would leave
/// every podcast card empty. Retention is a COUNT per show (About's "episodes
/// kept", default 3), so a weekly show's newest episode is still here while a
/// daily show's are not; this window is the outer bound either way.
pub const PODCAST_WINDOW_HOURS: i64 = 7 * 24;
/// Episodes of one category a briefing covers (newest first).
const PODCAST_MAX_EPISODES: usize = 5;
/// Transcript characters per episode in the prompt (sampled, not truncated).
const PODCAST_EPISODE_CHARS: usize = 1200;
const MAX_PODCAST_PROMPT_CHARS: usize = 9000;
/// How many days of articles are kept (About's choice >
/// `THEDOREY_FEED_RETENTION_DAYS` > 30).
pub const RETENTION_DAYS_PREF: &str = "feed_article_retention_days";
pub const DEFAULT_RETENTION_DAYS: u32 = 30;
pub const MAX_RETENTION_DAYS: u32 = 365;

pub fn env_retention_days() -> u32 {
    std::env::var("THEDOREY_FEED_RETENTION_DAYS")
        .ok()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|n| (1..=MAX_RETENTION_DAYS).contains(n))
        .unwrap_or(DEFAULT_RETENTION_DAYS)
}

/// The retention actually enforced right now, in days.
pub fn retention_days(store: &Store) -> u32 {
    store
        .pref_get(RETENTION_DAYS_PREF)
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<u32>().ok())
        .filter(|n| (1..=MAX_RETENTION_DAYS).contains(n))
        .unwrap_or_else(env_retention_days)
}

pub fn retention_ms(store: &Store) -> i64 {
    i64::from(retention_days(store)) * 24 * 60 * 60 * 1000
}

/// Prune old articles for every profile (used after the setting changes).
pub fn prune_all_profiles(store: &Store) -> usize {
    let cutoff = crate::store::now_ms() - retention_ms(store);
    let ids: Vec<i64> = store
        .profiles_list()
        .map(|rows| rows.into_iter().map(|p| p.id).collect())
        .unwrap_or_else(|_| vec![crate::store::DEFAULT_PROFILE_ID]);
    ids.into_iter()
        .map(|id| store.feed_articles_prune(id, cutoff).unwrap_or(0))
        .sum()
}

/// Headlines shown on a briefing card (links back to the provider).
const CARD_HEADLINES: i64 = 5;
/// Clock ranges a card prints per episode before it just counts the rest.
const MAX_CARD_SPANS: usize = 3;
/// How many feed summaries one nightly pass may write. A summary is one model
/// turn per feed, so this is the whole night's model budget for the reader —
/// large enough to catch a fresh subscription up, small enough to leave the
/// box's cores to whatever else the night is for.
const FEED_SUMMARIES_NIGHTLY: usize = 8;
/// The tick only decides how SOON a nightly job that has become due is
/// noticed; the collection itself is once a day, in a quiet hour.
const SCHEDULER_TICK: Duration = Duration::from_secs(15 * 60);
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_EXCERPT_CHARS: usize = 600;
/// Full article body kept for offline reading (HTML characters).
const MAX_CONTENT_CHARS: usize = 20_000;
const MAX_PROMPT_ARTICLES: usize = 24;
const MAX_PROMPT_CHARS: usize = 7000;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BriefingStatus {
    /// Stored articles inside the window.
    pub articles: i64,
    /// One entry per category that has a briefing, newest first. A category
    /// carrying both stored articles and transcribed episodes is ONE entry.
    pub categories: Vec<CategoryBriefing>,
    /// Why the last briefing run could not summarize (cleared on success).
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryBriefing {
    /// What the summary was written from: "articles" (feed headlines),
    /// "podcast" (transcripts) or "mixed" (both).
    pub source: String,
    pub category: String,
    pub summary: String,
    /// Outlets whose articles fed the summary.
    pub providers: Vec<String>,
    /// Shows whose episodes fed the summary.
    pub shows: Vec<String>,
    pub article_count: i64,
    pub episode_count: i64,
    pub model: Option<String>,
    pub window_hours: i64,
    pub generated_ms: i64,
    /// The newest headlines the summary covers (links for the card).
    pub articles: Vec<FeedArticle>,
    /// The transcribed episodes it covers (the card's podcast "headlines").
    pub episodes: Vec<PodcastBriefingEpisode>,
    /// Exactly what the spoken reading says, built from this summary — the
    /// card shows it as a read-along, so it needs no extra round trip and can
    /// never drift from the audio.
    pub narration: String,
}

/// One transcribed episode behind a briefing card (the card's
/// "headline": the episode itself, linking to the show's own page).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PodcastBriefingEpisode {
    pub episode_id: String,
    pub feed_url: String,
    /// The show (the podcast's own title).
    pub show: String,
    pub title: String,
    pub link: Option<String>,
    pub published: Option<String>,
    pub published_ms: i64,
    /// The episode's own AI summary, when the pipeline has written one.
    pub excerpt: Option<String>,
    /// The minutes of the episode the briefing read, e.g. `12:30–18:00`.
    /// `None` when the summary was written from a whole-episode sample (or by
    /// a build that did not record it).
    pub minutes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RefreshReport {
    /// Feeds fetched successfully this run.
    pub feeds: usize,
    /// Article rows written (insert + update).
    pub articles: usize,
    /// Category briefings (re)generated.
    pub summaries: usize,
    pub errors: Vec<String>,
}
const BRIEFING_SYSTEM: &str = "You write a short neutral briefing for one topic from the news feeds and \
    podcast episodes a user follows. You get news stories (outlet, headline, excerpt) and/or podcast episodes (show, \
    episode summary, transcript passages). A transcript passage is a selection from the episode, not the whole of it: \
    never say the episode covered something no passage says. Write: first one paragraph of 2-4 sentences on what stands out across all \
of it (name outlets and shows where it helps), then up to five bullet lines, each starting with \"- \" and ending \
with the outlet or show in parentheses. Plain text only: no markdown headings, no URLs, no invented facts, no \
guest names or numbers that are not in the input. Use only the material given. Skip ads, sponsor reads and \
cross-promotion. If the material is unrelated, say what the day's mix looks like instead of inventing a theme.";

/// One Ollama run at a time, app-wide: the scheduler and a manual home-page
/// refresh must not queue two briefings through the same model.
fn generation_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/// Everything one category is briefed from: stored RSS articles and
/// transcribed podcast episodes, both newest first. One struct per category,
/// because a category is one briefing whatever the material arrived as.
#[derive(Debug, Clone, Default)]
struct CategoryMaterial {
    category: String,
    articles: Vec<FeedArticle>,
    episodes: Vec<PodcastEpisode>,
}

impl CategoryMaterial {
    /// When the newest material landed: an article's publication time or an
    /// episode's transcript time (the transcript is what the summary reads,
    /// and it lands days after the episode aired).
    fn newest_ms(&self) -> i64 {
        let articles = self
            .articles
            .iter()
            .map(|a| a.published_ms)
            .max()
            .unwrap_or(0);
        let episodes = self
            .episodes
            .iter()
            .map(|e| e.updated_ms)
            .max()
            .unwrap_or(0);
        articles.max(episodes)
    }

    fn source(&self) -> &'static str {
        match (self.articles.is_empty(), self.episodes.is_empty()) {
            (false, false) => "mixed",
            (true, false) => "podcast",
            // Nothing left (retention): the stored summary is all there is.
            (false, true) | (true, true) => "articles",
        }
    }
}

// ---------------------------------------------------------------------------
// Topics: the home page's high-level buckets
// ---------------------------------------------------------------------------

/// The closed set the home page organizes by. These are card KEYS, not a
/// keyword table: the classifier reads each story and picks one, so Nvidia and
/// AMD land in Technology without either name appearing here, and a story
/// about another country lands in International. A fixed set is what stops
/// thirty providers from making thirty cards.
pub const TOPICS: &[&str] = &[
    "International",
    "National",
    "Local",
    "Business",
    "Technology",
    "Science & Health",
    "Sports",
    "Entertainment",
    "Culture",
];

/// Where material sits before the classifier has read it (and where an answer
/// outside the list goes): one honest card, never a card per provider.
const DEFAULT_TOPIC: &str = "Top stories";
/// Items per classification call: enough to amortize a model load, small
/// enough that one call stays inside the background timeout.
const CLASSIFY_BATCH: usize = 24;
const CLASSIFY_EXCERPT_CHARS: usize = 220;

/// Who the briefing is for. The language is what everything is written in —
/// including headlines that arrived in another one — and the home is what
/// tells International from National from Local.
#[derive(Debug, Clone, Default)]
struct HomeContext {
    /// BCP-47-ish code the UI is set to ("en", "es-MX").
    language: String,
    /// English name of that language for the prompt ("English").
    language_label: String,
    /// Country the user is in ("United States"); empty when the UI has not
    /// told the shell yet.
    country: String,
    /// Postal code from the OTA lineup, when a guide is configured.
    postal: String,
}

impl HomeContext {
    fn language_name(&self) -> String {
        if !self.language_label.trim().is_empty() {
            return self.language_label.trim().to_string();
        }
        if self.language.trim().is_empty() {
            return "the user's language".into();
        }
        self.language.trim().to_string()
    }

    /// The "where the reader lives" line the classifier needs. Deliberately
    /// vague when the shell knows nothing: guessing a country is how Local
    /// fills with stories from another continent.
    fn home_line(&self) -> String {
        match (self.country.trim().is_empty(), self.postal.trim().is_empty()) {
            (true, _) => "Home: unknown (use International only for events clearly outside the user's country).".into(),
            (false, true) => format!("Home: {}", self.country.trim()),
            (false, false) => format!(
                "Home: {}, postal code {}",
                self.country.trim(),
                self.postal.trim()
            ),
        }
    }
}

/// The user's locale as the web layer last reported it (prefs written by
/// `feed_briefing_locale_set`), plus the postal code the guide already knows.
fn home_context(store: &Store, profile_id: i64) -> HomeContext {
    let pref = |key: String| {
        store
            .pref_get(&key)
            .ok()
            .flatten()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_default()
    };
    HomeContext {
        language: pref(format!("briefing_language:{profile_id}")),
        language_label: pref(format!("briefing_language_label:{profile_id}")),
        country: pref(format!("briefing_country:{profile_id}")),
        postal: lineup_postal_code().unwrap_or_default(),
    }
}

/// The postal code the app can honestly know: the Schedules Direct OTA lineup
/// id (`USA-OTA-85345`) is literally the answer the user gave the guide for
/// where they receive TV. No zip-code table, no geolocation call — and an
/// empty answer is fine (the classifier then has a country only).
pub(crate) fn lineup_postal_code() -> Option<String> {
    lineup_place().map(|(postal, _)| postal)
}

/// The postal code AND the country marker (`USA`, `CAN`, …) the OTA lineup id
/// carries. The country matters as much as the code: a bare postal code is
/// ambiguous on a world map, and the weather service is national.
pub(crate) fn lineup_place() -> Option<(String, String)> {
    let path = crate::sd_epg::default_db_path();
    if !path.exists() {
        return None;
    }
    let conn =
        rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()?;
    let mut stmt = conn.prepare("SELECT lineup FROM lineups").ok()?;
    let ids = stmt.query_map([], |r| r.get::<_, String>(0)).ok()?;
    for id in ids.flatten() {
        if !id.to_ascii_uppercase().contains("-OTA-") {
            continue;
        }
        let tail = id.rsplit('-').next().unwrap_or("");
        if tail.len() >= 4 && tail.chars().all(|c| c.is_ascii_digit()) {
            let country = id.split('-').next().unwrap_or("").to_string();
            return Some((tail.to_string(), country));
        }
    }
    None
}

/// Fold a label the model produced onto the closed set ("tech", "TECHNOLOGY",
/// "Science and Health" all resolve), so a near-miss cannot create a second
/// card about the same thing. Unknown labels return None and land in
/// `DEFAULT_TOPIC`.
fn normalize_topic(label: &str) -> Option<&'static str> {
    // Words joined without their connectors, so "Science & Health",
    // "Science and Health" and "science/health" are the same key.
    let fold = |text: &str| -> String {
        text.split(|c: char| !c.is_alphanumeric())
            .filter(|word| {
                !matches!(
                    word.to_ascii_lowercase().as_str(),
                    "and" | "the" | "of" | "a"
                )
            })
            .flat_map(|word| word.chars())
            .map(|c| c.to_ascii_lowercase())
            .collect()
    };
    let key = fold(label);
    if key.is_empty() {
        return None;
    }
    if let Some(exact) = TOPICS.iter().copied().find(|topic| fold(topic) == key) {
        return Some(exact);
    }
    if fold(DEFAULT_TOPIC) == key {
        return Some(DEFAULT_TOPIC);
    }
    // Models shorten a bucket ("Tech", "Science"); accept a prefix of at
    // least four characters, and only when it names exactly one bucket — an
    // ambiguous fragment stays unclassified rather than guessing a card.
    if key.len() >= 4 {
        let mut candidates: Vec<&'static str> = TOPICS
            .iter()
            .copied()
            .filter(|topic| {
                let full = fold(topic);
                full.starts_with(&key) || key.starts_with(&full)
            })
            .collect();
        if candidates.len() == 1 {
            return candidates.pop();
        }
    }
    None
}

/// One item the classifier reads: an id it must echo back, and the text it
/// files. Articles pass their headline and excerpt; episodes their title and
/// own summary.
fn classify_item_line(id: &str, label: &str, text: &str, excerpt: Option<&str>) -> String {
    let mut line = format!("- id={id} | [{label}] {}", text.trim());
    if let Some(excerpt) = excerpt.map(str::trim).filter(|e| !e.is_empty()) {
        line.push_str(" — ");
        line.push_str(&truncate(excerpt, CLASSIFY_EXCERPT_CHARS));
    }
    line.push('\n');
    line
}

const CLASSIFY_SYSTEM: &str = "You are the desk editor of one person's front page. Sort each item into exactly one \
topic bucket, choosing the bucket a reader would look under. Buckets:\n\
- International: events in another country, or between countries (foreign politics, conflict, disasters, elections).\n\
- National: events in the user's own country that are not local to them.\n\
- Local: events in the user's own city/region — use the Home line (country and postal code) to decide, and only when \
the item is clearly about that area.\n\
- Business: companies, markets, the economy, deals, earnings.\n\
- Technology: computing, hardware, software, chips, AI, gadgets, the internet. A company story belongs here (or in \
Business) even when the company is foreign.\n\
- Science & Health: research, medicine, space, climate, nature.\n\
- Sports: games, leagues, athletes.\n\
- Entertainment: film, TV, music, streaming, celebrity.\n\
- Culture: books, art, food, travel, lifestyle, religion, education.\n\
Subject wins over geography for company, product, research, sport and entertainment stories; geography decides general \
news. Answer with JSON only, no prose: {\"items\":[{\"id\":\"<the id exactly as given>\",\"topic\":\"<bucket>\",\"title\":\"<headline in the target language, ONLY when the item is not already in it>\"}]}. \
Omit \"title\" when no translation is needed. Translate faithfully, keep names and numbers, add no commentary.";

fn classify_prompt(ctx: &HomeContext, items: &[(String, String)]) -> String {
    let mut prompt = format!(
        "Target language: {} ({})\n{}\nItems:\n",
        ctx.language_name(),
        if ctx.language.trim().is_empty() {
            "unknown"
        } else {
            ctx.language.trim()
        },
        ctx.home_line()
    );
    for (_, line) in items {
        prompt.push_str(line);
    }
    prompt
}

/// Parse the classifier's answer leniently: models wrap JSON in fences and
/// sometimes answer a bare array. Entries without a usable id/topic are
/// dropped here and land in `DEFAULT_TOPIC` at the call site.
fn parse_classification(raw: &str) -> Vec<(String, String, Option<String>)> {
    let start = raw.find(['{', '[']);
    let end = raw.rfind(['}', ']']);
    let Some(json) = start.zip(end).map(|(s, e)| &raw[s..=e]) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return Vec::new();
    };
    let list = value
        .get("items")
        .and_then(|items| items.as_array())
        .or_else(|| value.as_array());
    let Some(list) = list else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|item| {
            let id = item.get("id")?.as_str()?.trim().to_string();
            let topic = item.get("topic")?.as_str()?.to_string();
            let title = item
                .get("title")
                .and_then(|t| t.as_str())
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string);
            (!id.is_empty()).then_some((id, topic, title))
        })
        .collect()
}

/// Categories compare case-insensitively: the catalog names a podcast
/// category and an RSS category identically, and a hand-added feed typed
/// "technology" belongs on the same card.
fn same_category(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

/// Ask the model where a batch of items belongs and file the answers.
///
/// One call per `CLASSIFY_BATCH` items, and an item is never retried forever:
/// a batch the model cannot answer is filed under `DEFAULT_TOPIC`, so the next
/// tick moves on instead of re-asking the same stories every 15 minutes.
fn classify_pending(
    store: &Store,
    profile_id: i64,
    ctx: &HomeContext,
    model: Option<&str>,
) -> Result<usize, String> {
    let now = crate::store::now_ms();
    let news_since = now - WINDOW_HOURS * 60 * 60 * 1000;
    let cast_since = now - PODCAST_WINDOW_HOURS * 60 * 60 * 1000;
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| crate::ollama::model_for("analysis"));
    let mut filed = 0usize;

    loop {
        let batch = store.feed_articles_untopiced(profile_id, news_since, CLASSIFY_BATCH as i64)?;
        if batch.is_empty() {
            break;
        }
        let lines: Vec<(String, String)> = batch
            .iter()
            .map(|article| {
                (
                    article.article_id.clone(),
                    classify_item_line(
                        &article.article_id,
                        &article.provider,
                        &article.title,
                        article.excerpt.as_deref(),
                    ),
                )
            })
            .collect();
        let answer =
            crate::ollama::chat_json(CLASSIFY_SYSTEM, &classify_prompt(ctx, &lines), Some(&model))?;
        let parsed = parse_classification(&answer);
        let rows: Vec<(String, String, Option<String>)> = batch
            .iter()
            .map(|article| {
                let matched = parsed.iter().find(|(id, _, _)| id == &article.article_id);
                let topic = matched
                    .and_then(|(_, topic, _)| normalize_topic(topic))
                    .unwrap_or(DEFAULT_TOPIC);
                let title_local = matched.and_then(|(_, _, title)| title.clone());
                (article.article_id.clone(), topic.to_string(), title_local)
            })
            .collect();
        let written = store.feed_article_topics_set(profile_id, &rows)?;
        filed += written;
        if written == 0 {
            break; // nothing to update (rows vanished): stop rather than spin
        }
    }

    loop {
        let batch =
            store.podcast_episodes_untopiced(profile_id, cast_since, CLASSIFY_BATCH as i64)?;
        if batch.is_empty() {
            break;
        }
        let lines: Vec<(String, String)> = batch
            .iter()
            .map(|episode| {
                (
                    episode.episode_id.clone(),
                    classify_item_line(
                        &episode.episode_id,
                        &episode.podcast_title,
                        &episode.title,
                        episode.summary.as_deref(),
                    ),
                )
            })
            .collect();
        let answer =
            crate::ollama::chat_json(CLASSIFY_SYSTEM, &classify_prompt(ctx, &lines), Some(&model))?;
        let parsed = parse_classification(&answer);
        let rows: Vec<(String, String)> = batch
            .iter()
            .map(|episode| {
                let topic = parsed
                    .iter()
                    .find(|(id, _, _)| id == &episode.episode_id)
                    .and_then(|(_, topic, _)| normalize_topic(topic))
                    .unwrap_or(DEFAULT_TOPIC);
                (episode.episode_id.clone(), topic.to_string())
            })
            .collect();
        let written = store.podcast_episode_topics_set(profile_id, &rows)?;
        filed += written;
        if written == 0 {
            break;
        }
    }
    Ok(filed)
}

/// The material of every TOPIC, with both sources merged into it: a story and
/// an episode the classifier filed under Technology are one Technology card.
fn topic_material(
    store: &Store,
    profile_id: i64,
    catalog: Option<&Catalog>,
) -> Result<Vec<CategoryMaterial>, String> {
    let now = crate::store::now_ms();
    let since = now - WINDOW_HOURS * 60 * 60 * 1000;
    let mut groups: Vec<CategoryMaterial> = Vec::new();
    for topic in store.feed_article_topics(profile_id, since)? {
        let articles =
            store.feed_articles_for_topic(profile_id, &topic, since, MAX_PROMPT_ARTICLES as i64)?;
        if articles.is_empty() {
            continue;
        }
        merge_groups(&mut groups, &topic, articles, Vec::new());
    }
    // Material the classifier has not reached yet still belongs on the page.
    let pending = store.feed_articles_untopiced(profile_id, since, MAX_PROMPT_ARTICLES as i64)?;
    if !pending.is_empty() {
        merge_groups(&mut groups, DEFAULT_TOPIC, pending, Vec::new());
    }
    let podcasts = podcast_groups(
        store,
        profile_id,
        now - PODCAST_WINDOW_HOURS * 60 * 60 * 1000,
    );
    let _ = catalog; // the topic is stored on the episode, not derived from the catalog
    for (topic, episodes) in podcasts {
        merge_groups(&mut groups, &topic, Vec::new(), episodes);
    }
    groups.sort_by(|a, b| a.category.to_lowercase().cmp(&b.category.to_lowercase()));
    Ok(groups)
}

/// Merge one source into a topic's group without duplicating an item.
fn merge_groups(
    groups: &mut Vec<CategoryMaterial>,
    topic: &str,
    articles: Vec<FeedArticle>,
    episodes: Vec<PodcastEpisode>,
) {
    match groups
        .iter_mut()
        .find(|group| same_category(&group.category, topic))
    {
        Some(group) => {
            for article in articles {
                if !group
                    .articles
                    .iter()
                    .any(|seen| seen.article_id == article.article_id)
                {
                    group.articles.push(article);
                }
            }
            for episode in episodes {
                if !group
                    .episodes
                    .iter()
                    .any(|seen| seen.episode_id == episode.episode_id)
                {
                    group.episodes.push(episode);
                }
            }
            group
                .articles
                .sort_by(|a, b| b.published_ms.cmp(&a.published_ms));
            group
                .episodes
                .sort_by(|a, b| b.published_ms.cmp(&a.published_ms));
        }
        None => groups.push(CategoryMaterial {
            category: topic.to_string(),
            articles,
            episodes,
        }),
    }
}

/// Briefings for the home page, each with its newest material attached.
///
/// `catalog` resolves a podcast's category; without it (or for a show the
/// snapshot does not list) the show gets a card of its own, exactly like a
/// hand-added RSS feed.
pub fn status(
    store: &Store,
    profile_id: i64,
    catalog: Option<&Catalog>,
) -> Result<BriefingStatus, String> {
    let now = crate::store::now_ms();
    let since = now - WINDOW_HOURS * 60 * 60 * 1000;
    let material = topic_material(store, profile_id, catalog)?;
    let mut categories = Vec::new();
    for digest in store.feed_digests_list(profile_id)? {
        let group = material
            .iter()
            .find(|material| same_category(&material.category, &digest.category));
        // Headlines come from the retained store (30 days), not the briefing
        // window: a card written yesterday still links its stories today. The
        // digest key IS the topic, so the card lists exactly the material its
        // summary was written over.
        let articles = if digest.article_count > 0 {
            let mut headlines = store.feed_articles_for_topic(
                profile_id,
                &digest.category,
                since - retention_ms(store),
                CARD_HEADLINES,
            )?;
            if headlines.is_empty() && same_category(&digest.category, DEFAULT_TOPIC) {
                headlines = store.feed_articles_untopiced(
                    profile_id,
                    since - retention_ms(store),
                    CARD_HEADLINES,
                )?;
            }
            headlines
        } else {
            Vec::new()
        };
        let episodes: Vec<PodcastBriefingEpisode> = group
            .map(|material| {
                material
                    .episodes
                    .iter()
                    .take(CARD_HEADLINES as usize)
                    .map(|episode| episode_card(episode, &digest.sources))
                    .collect()
            })
            .unwrap_or_default();
        let mut shows: Vec<String> = Vec::new();
        if let Some(material) = group {
            for episode in &material.episodes {
                if !shows.iter().any(|show| show == &episode.podcast_title) {
                    shows.push(episode.podcast_title.clone());
                }
            }
        }
        let narration = narration_script(&digest.category, &digest.summary);
        categories.push(CategoryBriefing {
            source: group
                .map(|material| material.source())
                .unwrap_or("articles")
                .to_string(),
            category: digest.category,
            summary: digest.summary,
            providers: digest.providers,
            shows,
            article_count: digest.article_count,
            episode_count: digest.episode_count,
            model: digest.model,
            window_hours: digest.window_hours,
            generated_ms: digest.generated_ms,
            articles,
            episodes,
            narration,
        });
    }
    Ok(BriefingStatus {
        articles: store.feed_articles_count(profile_id, since)?,
        categories,
        last_error: store
            .pref_get(&error_key(profile_id))
            .ok()
            .flatten()
            .filter(|e| !e.trim().is_empty()),
    })
}

/// The card's headline for one episode: the episode itself, with the show
/// name as its provider, the pipeline's own summary as the excerpt, and the
/// minutes of the transcript the briefing read (matched by episode id, so a
/// card never claims another episode's minutes).
fn episode_card(
    episode: &PodcastEpisode,
    sources: &[BriefingEpisodeSource],
) -> PodcastBriefingEpisode {
    let minutes = sources
        .iter()
        .find(|source| source.episode_id == episode.episode_id)
        .and_then(|source| spans_label(&source.spans));
    PodcastBriefingEpisode {
        episode_id: episode.episode_id.clone(),
        feed_url: episode.feed_url.clone(),
        show: episode.podcast_title.clone(),
        title: episode.title.clone(),
        link: episode.link.clone(),
        published: episode.published.clone(),
        published_ms: episode.published_ms,
        excerpt: episode
            .summary
            .as_deref()
            .map(|s| truncate(s, MAX_EXCERPT_CHARS)),
        minutes,
    }
}

/// `12:30–18:00` — the minutes of one episode a briefing read, up to
/// `MAX_CARD_SPANS` ranges (then a count, so a scattered selection does not
/// turn the card's headline into a paragraph). Neighbouring ranges merge
/// first: an hour of discussion is one span, not sixty.
fn spans_label(spans: &[BriefingSpan]) -> Option<String> {
    if spans.is_empty() {
        return None;
    }
    let mut merged: Vec<(i64, i64)> = Vec::new();
    for span in spans {
        match merged.last_mut() {
            Some(last) if span.start_seconds <= last.1 => {
                last.1 = last.1.max(span.end_seconds);
            }
            _ => merged.push((span.start_seconds, span.end_seconds)),
        }
    }
    let shown: Vec<String> = merged
        .iter()
        .take(MAX_CARD_SPANS)
        .map(|(start, end)| {
            format!(
                "{}–{}",
                crate::podcast_ai::clock(*start),
                crate::podcast_ai::clock(*end)
            )
        })
        .collect();
    let extra = merged.len().saturating_sub(MAX_CARD_SPANS);
    Some(if extra > 0 {
        format!("{} +{extra} more", shown.join(", "))
    } else {
        shown.join(", ")
    })
}

fn error_key(profile_id: i64) -> String {
    format!("feed_briefing_error:{profile_id}")
}

// ---------------------------------------------------------------------------
// Fetch + store
// ---------------------------------------------------------------------------

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(FETCH_TIMEOUT)
        // No cookies, no viewer fingerprint: feeds are public documents.
        .user_agent(format!(
            "Mozilla/5.0 (X11; Linux) thedorey/{}",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|e| format!("http client: {e}"))
}

fn fetch_feed(http: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
    // Same rule as the story URL column: only web documents.
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("not an http(s) feed URL".into());
    }
    let resp = http
        .get(url)
        .header(
            reqwest::header::ACCEPT,
            "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
        )
        .send()
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.text().map_err(|e| e.to_string())
}

/// Fetch every subscribed feed of `profile_id` and store its articles.
///
/// Per-feed failures are reported, never fatal: one dead feed must not stop
/// the other providers' articles from landing.
pub fn sync(
    store: &Store,
    profile_id: i64,
    catalog: Option<&Catalog>,
) -> Result<RefreshReport, String> {
    let subs = store.feeds_list(profile_id)?;
    let mut report = RefreshReport::default();
    if subs.is_empty() {
        return Ok(report);
    }
    let http = client()?;
    let now = crate::store::now_ms();

    for sub in &subs {
        let feed_url = sub.feed_url.trim();
        match fetch_feed(&http, feed_url).and_then(|xml| parse_feed(&xml)) {
            Ok(feed) => {
                let category = category_for(catalog, feed_url, &sub.title, &feed);
                let rows: Vec<FeedArticle> = feed
                    .items
                    .iter()
                    .filter_map(|item| {
                        article_from_item(feed_url, &sub.title, &category, item, now)
                    })
                    .collect();
                if rows.is_empty() {
                    report.errors.push(format!("{}: no items", sub.title));
                    continue;
                }
                let newest = rows.iter().map(|r| r.published_ms).max().unwrap_or(now);
                let newest_iso = iso_from_ms(newest);
                report.articles += store.feed_articles_upsert(profile_id, &rows)?;
                report.feeds += 1;
                // Keep the reader's unread dot in step with what the shell
                // just stored (same bookkeeping a reader visit does).
                let _ = store.feed_record_latest(
                    profile_id,
                    feed_url,
                    Some(&newest_iso),
                    &iso_from_ms(now),
                );
            }
            Err(e) => report.errors.push(format!("{}: {e}", sub.title)),
        }
    }

    let _ = store.feed_articles_prune(profile_id, now - retention_ms(store));
    // Briefings are pruned where both sources are known (regenerate_stale):
    // a podcast-only category is not in any feed's list and must survive this
    // sync.
    Ok(report)
}

/// Fetch ONE subscribed feed and store its newest items now (the reader's
/// prefetch). Returns the number of article rows written. No model run.
pub fn refresh_one(
    store: &Store,
    profile_id: i64,
    feed_url: &str,
    catalog: Option<&Catalog>,
) -> Result<usize, String> {
    let feed_url = feed_url.trim();
    let subs = store.feeds_list(profile_id)?;
    let sub = subs
        .iter()
        .find(|s| s.feed_url == feed_url)
        .ok_or_else(|| "that feed is not subscribed".to_string())?;
    let http = client()?;
    let now = crate::store::now_ms();
    let parsed = fetch_feed(&http, feed_url).and_then(|xml| parse_feed(&xml))?;
    let category = category_for(catalog, feed_url, &sub.title, &parsed);
    let rows: Vec<FeedArticle> = parsed
        .items
        .iter()
        .filter_map(|item| article_from_item(feed_url, &sub.title, &category, item, now))
        .collect();
    if rows.is_empty() {
        return Err("the feed has no items".into());
    }
    let newest = rows.iter().map(|r| r.published_ms).max().unwrap_or(now);
    let written = store.feed_articles_upsert(profile_id, &rows)?;
    let _ = store.feed_record_latest(
        profile_id,
        feed_url,
        Some(&iso_from_ms(newest)),
        &iso_from_ms(now),
    );
    let _ = store.feed_articles_prune(profile_id, now - retention_ms(store));
    Ok(written)
}

/// Refresh articles and (optionally) the briefings that have new material.
///
/// The first refresh of a new calendar day also REGENERATES every briefing,
/// even when no story is newer than yesterday's run: "today's briefing" must
/// be today's, not a digest stamped with yesterday's newest article. The day
/// stamp keeps that to one forced pass per day (`feed_briefing_day:<profile>`).
/// `force_all` (an explicit `feed_briefing_refresh` from an older client
/// — the home page no longer renders these cards) skips that stamp: a card
/// written from material the prompt has since been fixed for is otherwise
/// stuck on screen until tomorrow, and pressing Refresh would look broken.
pub fn refresh(
    store: &Store,
    profile_id: i64,
    catalog: Option<&Catalog>,
    model: Option<&str>,
    summarize: bool,
    force_all: bool,
) -> RefreshReport {
    let mut report = match sync(store, profile_id, catalog) {
        Ok(report) => report,
        Err(e) => RefreshReport {
            errors: vec![e],
            ..RefreshReport::default()
        },
    };
    if summarize {
        // File new material under its topic before summarizing: the cards are
        // topics, and a story nobody has read yet has none. This is the ONLY
        // place classification runs, so a read (status) never loads a model.
        let ctx = home_context(store, profile_id);
        if let Err(e) = classify_pending(store, profile_id, &ctx, model) {
            report.errors.push(format!("topic classification: {e}"));
        }
        let day_key = briefing_day_key(profile_id);
        let today = day_stamp(crate::store::now_ms());
        let last_day = store.pref_get(&day_key).ok().flatten().unwrap_or_default();
        let daily = force_all || last_day != today;
        // ONE pass over every category: stored articles and podcast
        // transcripts are the same material now, so a topic is summarized once
        // a day and once per new transcript — never twice for the same name.
        let (summaries, errors) = regenerate_stale(store, profile_id, catalog, model, daily);
        // Only claim the day once something usable happened, so a dead model
        // is retried on the next tick instead of leaving an empty home page.
        // A category that failed is still stale and gets retried by the
        // between-syncs pass, so claiming the day here is safe.
        if daily && (summaries > 0 || errors.is_empty()) {
            let _ = store.pref_set(&day_key, &today);
        }
        report.summaries += summaries;
        report.errors.extend(errors);
    }
    // Remember the first real failure for the home page; a concurrent run's
    // lock message is transient noise, never a reason to alarm the user.
    let notable: Vec<&String> = report
        .errors
        .iter()
        .filter(|e| !e.contains("already in progress"))
        .collect();
    let _ = store.pref_set(
        &error_key(profile_id),
        notable.first().map(|e| e.as_str()).unwrap_or(""),
    );
    report
}

/// The group a provider's articles are filed under: the catalog's category for
/// the feed URL, else the feed's own `<category>`, else the provider's title.
///
/// The last fallback matters: most outlets publish several feeds under one
/// host with different topics (NPR's news and music feeds), so a host-based
/// guess would merge unrelated providers into one briefing. A hand-added feed
/// that names no category gets its own card instead of a shared "Other" pile.
fn category_for(
    catalog: Option<&Catalog>,
    feed_url: &str,
    provider: &str,
    feed: &ParsedFeed,
) -> String {
    if let Some(cat) = catalog.and_then(|c| {
        let row = c.feed_by_url(feed_url)?;
        let id = row.category_id?;
        c.categories()
            .into_iter()
            .find(|k| k.id == id)
            .map(|k| k.name)
    }) {
        let cat = cat.trim().to_string();
        if !cat.is_empty() {
            return cat;
        }
    }
    if let Some(cat) = feed.categories.iter().find(|c| !c.trim().is_empty()) {
        return cat.trim().to_string();
    }
    if let Some(cat) = feed
        .items
        .iter()
        .flat_map(|i| i.categories.iter())
        .find(|c| !c.trim().is_empty())
    {
        return cat.trim().to_string();
    }
    let provider = provider.trim();
    if provider.is_empty() {
        "Other".to_string()
    } else {
        provider.to_string()
    }
}

// ---------------------------------------------------------------------------
// Ollama briefings
// ---------------------------------------------------------------------------

fn briefing_day_key(profile_id: i64) -> String {
    format!("feed_briefing_day:{profile_id}")
}

/// `YYYY-MM-DD` for the day a briefing belongs to. UTC: the shell has no
/// timezone database, and a fixed stamp is better than one that shifts with
/// DST — the daily pass therefore lands at the first refresh after UTC
/// midnight, and "Refresh now" always works by hand.
fn day_stamp(now_ms: i64) -> String {
    iso_from_ms(now_ms).chars().take(10).collect()
}

/// Regenerate the categories whose material is newer than their briefing (or
/// all of them when `force` — the daily pass). Returns (summaries written,
/// errors).
///
/// Both sources are grouped first: an RSS topic and a podcast category of the
/// same name are ONE category, summarized once, so a story and an episode
/// about the same thing land in one briefing instead of two cards. Staleness
/// is the newest of an article's publication time and an episode's transcript
/// time — a transcript lands days after airing and still has to change the
/// card.
pub fn regenerate_stale(
    store: &Store,
    profile_id: i64,
    catalog: Option<&Catalog>,
    model: Option<&str>,
    force: bool,
) -> (usize, Vec<String>) {
    let now = crate::store::now_ms();
    // try_lock FIRST: a manual refresh and the scheduler should not both
    // talk to the model, and the loser simply reuses what the winner writes.
    let Ok(_guard) = generation_lock().try_lock() else {
        return (0, vec!["a briefing run is already in progress".into()]);
    };
    let ctx = home_context(store, profile_id);
    let mut errors = Vec::new();
    let material = match topic_material(store, profile_id, catalog) {
        Ok(material) => material,
        Err(e) => return (0, vec![e]),
    };
    // A briefing whose topic has no material left (every feed and show in it
    // was unsubscribed) must not linger on the home page. A topic whose
    // articles are older than the briefing window but still retained keeps
    // its card, exactly like before.
    let keep: Vec<String> = store
        .feed_article_topics(profile_id, now - retention_ms(store))
        .unwrap_or_default()
        .into_iter()
        .chain(material.iter().map(|group| group.category.clone()))
        .chain(std::iter::once(DEFAULT_TOPIC.to_string()))
        .collect();
    if !keep.is_empty() {
        let _ = store.feed_digests_prune_missing(profile_id, &keep);
    }
    if material.is_empty() {
        return (0, errors);
    }
    let existing = store.feed_digests_list(profile_id).unwrap_or_default();
    let mut written = 0usize;

    for group in &material {
        let newest = group.newest_ms();
        if let Some(current) = existing
            .iter()
            .find(|digest| same_category(&digest.category, &group.category))
        {
            if !force && current.generated_ms >= newest {
                continue; // nothing new since the last briefing
            }
        }
        match digest_category(store, profile_id, group, model, &ctx) {
            Ok(()) => written += 1,
            Err(e) => errors.push(format!("{}: {e}", group.category)),
        }
    }
    (written, errors)
}

fn digest_category(
    store: &Store,
    profile_id: i64,
    material: &CategoryMaterial,
    model: Option<&str>,
    ctx: &HomeContext,
) -> Result<(), String> {
    let input = briefing_prompt(&material.category, material, ctx);
    // Prose over a few thousand characters is the `analysis` contract; the
    // task resolver keeps the user's About choice when it can serve it and
    // otherwise uses the best fitting prose model on this machine.
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| crate::ollama::model_for("analysis"));
    let summary = crate::ollama::chat(BRIEFING_SYSTEM, &input.prompt, Some(&model))?;
    let summary = summary.trim().to_string();
    if summary.is_empty() {
        return Err("the model returned an empty summary".into());
    }
    let mut providers: Vec<String> = Vec::new();
    for article in &material.articles {
        if !providers.iter().any(|p| p == &article.provider) {
            providers.push(article.provider.clone());
        }
    }
    let digest = FeedDigest {
        category: material.category.clone(),
        summary,
        providers,
        article_count: material.articles.len() as i64,
        episode_count: material.episodes.len() as i64,
        // The model that actually wrote it, which is not necessarily the
        // app-wide default any more.
        model: Some(model.clone()),
        // The card covers both windows, so it says the longer one.
        window_hours: if material.episodes.is_empty() {
            WINDOW_HOURS
        } else {
            PODCAST_WINDOW_HOURS
        },
        // Wall-clock, clamped up to the newest material: a feed that dates a
        // story in the future must not look newer than its briefing on every
        // tick (and be re-summarized forever). "Summarized …" therefore reads
        // honestly even for an episode transcribed days after it aired.
        generated_ms: material.newest_ms().max(crate::store::now_ms()),
        // What the prompt actually read, so the card can show the minutes.
        sources: input.sources,
    };
    store.feed_digest_put(profile_id, &digest)
}

// ---------------------------------------------------------------------------
// Podcast material (subscribed shows → transcripts, filed by category)
// ---------------------------------------------------------------------------

/// Transcribed episodes of every topic, newest first. This is the material
/// both the briefing and the home page's cards are built from, so a card can
/// only ever show episodes its summary was written over. The topic is stored
/// on the episode row (the classifier read it), not guessed from the show's
/// catalog category — a tech podcast's episode about a film is Entertainment.
fn podcast_groups(
    store: &Store,
    profile_id: i64,
    since_ms: i64,
) -> Vec<(String, Vec<PodcastEpisode>)> {
    let Ok(rows) = store.podcast_episodes_list(profile_id) else {
        return Vec::new();
    };
    let mut groups: Vec<(String, Vec<PodcastEpisode>)> = Vec::new();
    for episode in rows {
        if episode.transcript_state != crate::podcast_ai::TRANSCRIPT_DONE
            || episode.published_ms < since_ms
        {
            continue;
        }
        let category = if episode.topic.trim().is_empty() {
            DEFAULT_TOPIC.to_string()
        } else {
            episode.topic.trim().to_string()
        };
        match groups.iter_mut().find(|(name, _)| name == &category) {
            Some((_, list)) => list.push(episode),
            None => groups.push((category, vec![episode])),
        }
    }
    for (_, episodes) in &mut groups {
        episodes.sort_by(|a, b| b.published_ms.cmp(&a.published_ms));
        episodes.truncate(PODCAST_MAX_EPISODES);
    }
    groups.sort_by(|a, b| a.0.cmp(&b.0));
    groups
}

/// Bounded "outlet — headline — excerpt" block for the model.
fn article_block(articles: &[FeedArticle]) -> String {
    let mut block = String::new();
    for article in articles.iter().take(MAX_PROMPT_ARTICLES) {
        let excerpt = article.excerpt.as_deref().map(|e| e.trim()).unwrap_or("");
        let mut line = format!("- [{}] {}", article.provider, article.title.trim());
        if !excerpt.is_empty() {
            line.push_str(" — ");
            line.push_str(excerpt);
        }
        line.push('\n');
        if block.len() + line.len() > MAX_PROMPT_CHARS {
            break;
        }
        block.push_str(&line);
    }
    block
}

/// Bounded "show — episode — episode summary — transcript excerpt" block. The
/// transcript wins (that is the material the briefing reads); an episode whose
/// sidecar is gone falls back to its own AI summary.
///
/// The second half is what the client's prompt actually included, per
/// episode, so the digest can remember the minutes it read.
fn podcast_block(episodes: &[PodcastEpisode]) -> (String, Vec<BriefingEpisodeSource>) {
    let mut block = String::new();
    let mut sources = Vec::new();
    for episode in episodes.iter().take(PODCAST_MAX_EPISODES) {
        let mut entry = format!(
            "- [{}] {} ({})\n",
            episode.podcast_title.trim(),
            episode.title.trim(),
            iso_from_ms(episode.published_ms)
                .chars()
                .take(10)
                .collect::<String>()
        );
        if let Some(summary) = episode
            .summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            entry.push_str(&format!("  Episode summary: {}\n", truncate(summary, 400)));
        }
        let mut source = None;
        if let Some(excerpt) = transcript_excerpt(episode) {
            entry.push_str(&format!("  {}: {}\n", excerpt.label, excerpt.digest));
            if !excerpt.spans.is_empty() {
                source = Some(BriefingEpisodeSource {
                    episode_id: episode.episode_id.clone(),
                    spans: excerpt
                        .spans
                        .iter()
                        .map(|(start, end)| BriefingSpan {
                            start_seconds: *start,
                            end_seconds: *end,
                        })
                        .collect(),
                });
            }
        }
        if block.len() + entry.len() > MAX_PODCAST_PROMPT_CHARS {
            break;
        }
        block.push_str(&entry);
        // Only an episode whose text made it into the prompt contributed.
        if let Some(source) = source {
            sources.push(source);
        }
    }
    (block, sources)
}

/// One episode's transcript material for the prompt: the passages themselves,
/// the label that tells the model what it is looking at, and the clock spans
/// those passages came from.
struct EpisodeExcerpt {
    label: &'static str,
    digest: String,
    spans: Vec<(i64, i64)>,
}

/// A bounded, timestamped transcript sample for one episode.
///
/// The passages where the episode's subject comes up are preferred: a card
/// written from a dozen fragments scattered across a 70-minute conversation
/// reads as a sequence of unrelated claims, and every episode in a category
/// card has to hold one line of argument for the digest to make sense. The
/// subject is the title's own topics, or — when the title names none ("TWiT
/// 1103", "Episode 412") or names something the transcript never says — the
/// episode's chapter titles. Only when neither works does the whole-episode
/// sample stand in, so a live special still contributes something.
fn transcript_excerpt(episode: &PodcastEpisode) -> Option<EpisodeExcerpt> {
    let path = Path::new(episode.file_path.as_deref()?);
    let chapter_titles: Vec<String> = episode
        .chapters
        .as_deref()
        .unwrap_or_default()
        .iter()
        .map(|chapter| chapter.title.clone())
        .collect();
    if let Some(excerpt) = crate::podcast_ai::transcript_excerpt_for(
        path,
        &episode.title,
        &chapter_titles,
        PODCAST_EPISODE_CHARS,
    ) {
        return Some(EpisodeExcerpt {
            label: if excerpt.from_chapters {
                "Transcript (the minutes where the episode's chapter topics are discussed)"
            } else {
                "Transcript (the minutes where the title's topics are discussed)"
            },
            digest: excerpt.text,
            spans: excerpt.spans,
        });
    }
    crate::podcast_ai::transcript_sample_for(path, PODCAST_EPISODE_CHARS).map(|digest| {
        EpisodeExcerpt {
            label: "Transcript",
            digest,
            spans: Vec::new(),
        }
    })
}

/// What one briefing prompt is made of: the text the model reads, and the
/// transcript minutes each included episode contributed.
struct BriefingPrompt {
    prompt: String,
    sources: Vec<BriefingEpisodeSource>,
}

/// The model's material list for one category: its news stories, then its
/// podcast episodes. Each half keeps its own budget, so a long backlog of
/// articles cannot squeeze the transcripts out (or the other way round).
fn briefing_prompt(
    category: &str,
    material: &CategoryMaterial,
    ctx: &HomeContext,
) -> BriefingPrompt {
    let mut prompt = format!(
        "Topic: {category}\nWrite in {}. Keep names, numbers and quotes as they are.\n",
        ctx.language_name()
    );
    let stories = article_block(&material.articles);
    if !stories.is_empty() {
        prompt.push_str("News stories (newest first):\n");
        prompt.push_str(&stories);
    }
    let (episodes, sources) = podcast_block(&material.episodes);
    if !episodes.is_empty() {
        prompt.push_str("Podcast episodes (newest first):\n");
        prompt.push_str(&episodes);
    }
    BriefingPrompt { prompt, sources }
}

// ---------------------------------------------------------------------------
// Per-feed summaries (the RSS reader's own card)
// ---------------------------------------------------------------------------

/// Stories one feed's summary is written from (newest first). Sixteen is
/// enough for a daily cycle of a wire service and small enough that the prompt
/// stays inside the background model timeout.
const FEED_PROMPT_ARTICLES: usize = 16;
/// How far back a feed summary looks. A weekly publication (a magazine, a
/// newsletter) has nothing in 24 h, and the reader would get an empty card.
pub const FEED_WINDOW_HOURS: i64 = 7 * 24;

const FEED_SYSTEM: &str = "You summarize what ONE publication is reporting right now, from its own \
recent stories (headline and excerpt each). Write one paragraph of 3-5 sentences on what stands out \
across them, naming the specific subjects, people and numbers that appear; then, on a new line, at most \
three comma-separated themes (no label, no punctuation before them). Plain text only: no markdown \
headings, no URLs, no invented facts. Use only the material given. Skip ads, sponsor reads and \
cross-promotion. A publication with one story gets one sentence about that story, never a claim about a \
pattern.";

/// One feed's prompt: which publication, which language to write in, then its
/// own newest stories.
fn feed_prompt(provider: &str, articles: &[FeedArticle], ctx: &HomeContext) -> String {
    format!(
        "Publication: {}\nWrite in {}.\nWhat it is reporting right now (newest first):\n{}",
        if provider.trim().is_empty() {
            "an unnamed feed"
        } else {
            provider.trim()
        },
        ctx.language_name(),
        article_block(articles)
    )
}

/// Summarize the subscribed feeds whose stories are newer than their summary.
///
/// Staleness is the newest article the last prompt read (`newest_ms`), not the
/// digest's wall-clock stamp: a feed that dates a story in the future must not
/// be re-summarized on every tick, and a summary written an hour after the
/// stories landed is still current. Returns (summaries written, errors).
///
/// `force` rewrites a feed even when nothing is newer (the reader's own button);
/// `max_feeds` bounds how many model runs one call may spend.
pub fn regenerate_feed_stale(
    store: &Store,
    profile_id: i64,
    model: Option<&str>,
    force: bool,
    max_feeds: usize,
) -> (usize, Vec<String>) {
    // The same lock the topic briefings use: one model call at a time
    // app-wide, so a background pass cannot stack on a user's press.
    let Ok(_guard) = generation_lock().try_lock() else {
        return (0, vec!["a summary run is already in progress".into()]);
    };
    let Ok(subscriptions) = store.feeds_list(profile_id) else {
        return (0, vec!["could not read feed subscriptions".into()]);
    };
    // Unsubscribed feeds must not leave a card behind.
    let keep: Vec<String> = subscriptions.iter().map(|s| s.feed_url.clone()).collect();
    let _ = store.feed_summaries_prune_missing(profile_id, &keep);

    let since = crate::store::now_ms() - FEED_WINDOW_HOURS * 60 * 60 * 1000;
    let existing = store.feed_summaries_list(profile_id).unwrap_or_default();
    let ctx = home_context(store, profile_id);
    let mut written = 0usize;
    let mut errors = Vec::new();
    for sub in &subscriptions {
        if written >= max_feeds.max(1) {
            break;
        }
        let Ok(articles) = store.feed_articles_for_feed(
            profile_id,
            &sub.feed_url,
            since,
            FEED_PROMPT_ARTICLES as i64,
        ) else {
            continue;
        };
        if articles.is_empty() {
            continue;
        }
        let newest = articles.iter().map(|a| a.published_ms).max().unwrap_or(0);
        if !force
            && existing
                .iter()
                .any(|s| s.feed_url == sub.feed_url && s.newest_ms >= newest)
        {
            continue;
        }
        match summarise_feed(store, profile_id, sub, &articles, &ctx, model) {
            Ok(()) => written += 1,
            Err(e) => errors.push(format!("{}: {e}", sub.title)),
        }
    }
    (written, errors)
}

/// Write ONE feed's summary from its stored articles.
fn summarise_feed(
    store: &Store,
    profile_id: i64,
    sub: &FeedSubscription,
    articles: &[FeedArticle],
    ctx: &HomeContext,
    model: Option<&str>,
) -> Result<(), String> {
    let model = model
        .map(str::to_string)
        .unwrap_or_else(|| crate::ollama::model_for("analysis"));
    let summary = crate::ollama::chat(
        FEED_SYSTEM,
        &feed_prompt(&sub.title, articles, ctx),
        Some(&model),
    )?;
    let summary = summary.trim().to_string();
    if summary.is_empty() {
        return Err("the model returned an empty summary".into());
    }
    let newest = articles.iter().map(|a| a.published_ms).max().unwrap_or(0);
    store.feed_summary_put(
        profile_id,
        &FeedSummary {
            feed_url: sub.feed_url.clone(),
            provider: sub.title.clone(),
            summary,
            article_count: articles.len() as i64,
            model: Some(model),
            generated_ms: crate::store::now_ms(),
            newest_ms: newest,
        },
    )
}

/// The stored summaries of every still-subscribed feed (the RSS reader's cards).
pub fn feed_summaries(store: &Store, profile_id: i64) -> Result<Vec<FeedSummary>, String> {
    let subscriptions = store.feeds_list(profile_id)?;
    let keep: Vec<String> = subscriptions.iter().map(|s| s.feed_url.clone()).collect();
    let _ = store.feed_summaries_prune_missing(profile_id, &keep);
    let mut rows = store.feed_summaries_list(profile_id)?;
    // A row written before the subscription was renamed keeps its old title:
    // the reader shows the CURRENT provider name.
    for row in &mut rows {
        if let Some(sub) = subscriptions.iter().find(|s| s.feed_url == row.feed_url) {
            row.provider = sub.title.clone();
        }
    }
    Ok(rows)
}

/// Summarize ONE feed right now, from the reader's own button: the fresh row
/// comes back so the page can render it without a second read.
pub fn summarise_feed_now(
    store: &Store,
    profile_id: i64,
    feed_url: &str,
    model: Option<&str>,
) -> Result<FeedSummary, String> {
    let subscriptions = store.feeds_list(profile_id)?;
    let sub = subscriptions
        .iter()
        .find(|s| s.feed_url == feed_url)
        .ok_or_else(|| "that feed is not subscribed".to_string())?;
    let Ok(_guard) = generation_lock().try_lock() else {
        return Err("a summary run is already in progress".into());
    };
    let since = crate::store::now_ms() - FEED_WINDOW_HOURS * 60 * 60 * 1000;
    let articles = store.feed_articles_for_feed(
        profile_id,
        feed_url,
        since,
        FEED_PROMPT_ARTICLES as i64,
    )?;
    if articles.is_empty() {
        return Err("this feed has no stored stories yet — refresh the shell's feed sync".into());
    }
    let ctx = home_context(store, profile_id);
    summarise_feed(store, profile_id, sub, &articles, &ctx, model)?;
    store
        .feed_summaries_list(profile_id)?
        .into_iter()
        .find(|s| s.feed_url == feed_url)
        .ok_or_else(|| "the summary could not be read back".to_string())
}

// ---------------------------------------------------------------------------
// Narrated briefings (a newscaster reading of the stored summary)
// ---------------------------------------------------------------------------

/// One generated reading of a briefing: the file on disk plus the script the
/// voice actually says, so the card can be honest about the words.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefingNarration {
    pub category: String,
    pub script: String,
    /// Absolute path — the web layer renders it through the asset protocol
    /// (`nativePathUrl`), which is scoped to `$APPDATA/**`.
    pub path: String,
    /// True when the identical script + voice was already on disk.
    pub cached: bool,
    pub voice: Option<String>,
    /// The briefing this reading belongs to.
    pub generated_ms: i64,
}

/// One reading at a time, app-wide: two clicks must not run two synthesisers
/// against the same output file.
fn narration_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

/// Wait for an in-flight synthesis instead of failing on it: the background
/// warm-up can be mid-way through the very category a user just pressed, and
/// "already being prepared" is not an answer a play button can use. Bounded,
/// so a wedged synthesiser cannot hang the press forever.
fn acquire_narration_lock() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    for _ in 0..300 {
        if let Ok(guard) = narration_lock().try_lock() {
            return Ok(guard);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("the narration is still being prepared — try again in a moment".into())
}

/// `<app-data>/briefing-audio` — inside the asset-protocol scope.
fn audio_dir(app: &crate::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("briefing-audio"))
        .map_err(|e| format!("app data dir: {e}"))
}

/// Filesystem-safe category name, so `Technology` and `Tech / AI` cannot
/// collide with another category's file.
fn slugify(text: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "briefing".into()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn fnv1a(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// How the category is said mid-sentence: "In the latest technology news".
/// An acronym (AI, TV) keeps its capitals — lowercasing it would make the
/// voice spell out something else — while a normal title falls to lowercase.
fn spoken_category(category: &str) -> String {
    let category = category.trim();
    if category.is_empty() {
        return "news".into();
    }
    let letters: Vec<char> = category.chars().filter(|c| c.is_alphabetic()).collect();
    let acronym = letters.len() > 1 && letters.iter().all(|c| c.is_uppercase());
    let said = if acronym {
        category.to_string()
    } else {
        category.to_lowercase()
    };
    // "Tech / AI" must not be read as "tech slash ai"; a separator between
    // two topics is said as "and".
    let mut cleaned = String::new();
    for c in said.chars() {
        if matches!(c, '/' | '&' | '+' | '|') {
            cleaned.push_str(" and ");
        } else {
            cleaned.push(c);
        }
    }
    let said = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    singular_last_noun(&said)
}

/// "In the latest movies news" is not English: the category is a topic label,
/// so a plural last word becomes the attributive singular (movies → movie,
/// cars → car, console video games → console video game). Words that only look
/// plural are left alone (`news`, `business`, `economics`).
fn singular_last_noun(category: &str) -> String {
    let (head, last) = match category.rsplit_once(' ') {
        Some((head, last)) => (Some(head), last),
        None => (None, category),
    };
    let lower = last.to_ascii_lowercase();
    // Singular words that merely end in `s` — stripping them would invent a
    // word ("new", "serie", "lense").
    const NOT_PLURAL: &[&str] = &[
        "news", "series", "lens", "chaos", "gas", "bias", "atlas", "canvas", "focus", "status",
        "virus", "plus", "class",
    ];
    let plural = last.chars().count() > 3
        && lower.ends_with('s')
        && !NOT_PLURAL.contains(&lower.as_str())
        && !lower.ends_with("ss")
        && !lower.ends_with("us")
        && !lower.ends_with("is")
        && !lower.ends_with("ics");
    if !plural {
        return category.to_string();
    }
    let singular: String = last.chars().take(last.chars().count() - 1).collect();
    match head {
        Some(head) if !head.is_empty() => format!("{head} {singular}"),
        _ => singular,
    }
}

/// Strip a list marker; `None` means the line is prose.
fn strip_list_marker(line: &str) -> Option<&str> {
    for marker in ["- ", "* ", "• ", "– "] {
        if let Some(rest) = line.strip_prefix(marker) {
            return Some(rest.trim());
        }
    }
    let digits = line.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits > 0 {
        let rest = &line[digits..];
        for marker in [". ", ") "] {
            if let Some(rest) = rest.strip_prefix(marker) {
                return Some(rest.trim());
            }
        }
    }
    None
}

/// Split the model's briefing (a paragraph plus "- …" bullets) into the lead
/// and the bullet lines. Markdown emphasis is stripped: nothing that sounds
/// like punctuation should reach the synthesiser.
fn split_briefing_summary(summary: &str) -> (String, Vec<String>) {
    let mut lead: Vec<String> = Vec::new();
    let mut bullets: Vec<String> = Vec::new();
    for raw in summary.lines() {
        let line = raw.replace("**", "").replace('`', "");
        let line = line.trim().trim_start_matches('#').trim();
        if line.is_empty() {
            continue;
        }
        match strip_list_marker(line) {
            Some(bullet) if !bullet.is_empty() => bullets.push(bullet.to_string()),
            Some(_) => {}
            None => lead.push(line.to_string()),
        }
    }
    (lead.join(" "), bullets)
}

/// A headline read as a sentence: "Senate passes budget (NPR)" becomes
/// "Senate passes budget, according to NPR." — a newscaster names the source;
/// a parenthesis read aloud does not.
fn bullet_sentence(bullet: &str) -> String {
    let mut text = bullet.trim().trim_end_matches(['.', ';', ',']).to_string();
    let mut attribution: Option<String> = None;
    if text.ends_with(')') {
        if let Some(open) = text.rfind('(') {
            let outlet = text[open + 1..text.len() - 1].trim().to_string();
            let ok =
                !outlet.is_empty() && outlet.len() <= 60 && !outlet.contains(['.', '?', '!', ':']);
            if ok {
                text.truncate(open);
                text = text
                    .trim()
                    .trim_end_matches([',', ';', ':'])
                    .trim()
                    .to_string();
                attribution = Some(outlet);
            }
        }
    }
    if text.is_empty() {
        return String::new();
    }
    let mut sentence = match attribution {
        Some(outlet) => format!("{}, according to {}", text, outlet),
        None => text,
    };
    sentence = sentence.trim().to_string();
    if let Some(first) = sentence.chars().next() {
        if first.is_lowercase() {
            sentence = format!("{}{}", first.to_uppercase(), &sentence[first.len_utf8()..]);
        }
    }
    if !sentence.ends_with(['.', '!', '?']) {
        sentence.push('.');
    }
    sentence
}

/// The newscaster script for one briefing: an "In the latest … news" opening
/// over the summary's own words, each headline as its own sentence, and a
/// sign-off. Deterministic on purpose — a model rewrite would add a second
/// chance to hallucinate facts the cards do not show.
fn narration_script(category: &str, summary: &str) -> String {
    let spoken = spoken_category(category);
    // "In the latest news news" when the category IS news.
    let frame = if spoken == "news" {
        "In the latest news".to_string()
    } else {
        format!("In the latest {spoken} news")
    };
    let (lead, bullets) = split_briefing_summary(summary);
    let mut script = String::new();
    let mut lead = lead.trim().trim_end_matches([';', ',']).trim().to_string();
    if !lead.is_empty() && !lead.ends_with(['.', '!', '?']) {
        lead.push('.');
    }
    if lead.is_empty() {
        script.push_str(&format!("{frame}, here is your briefing."));
    } else {
        script.push_str(&format!("{frame}, {lead}"));
    }
    for bullet in bullets {
        let sentence = bullet_sentence(&bullet);
        if sentence.is_empty() {
            continue;
        }
        script.push(' ');
        script.push_str(&sentence);
    }
    script.push_str(&format!(" That's today's {spoken} briefing."));
    script.chars().take(4000).collect()
}

/// File stem for one reading: category + a hash of the WORDS and the voice.
/// Identical script + voice therefore lands on the same file (reused instead
/// of re-synthesized), while a regenerated summary or a newly picked voice
/// gets its own.
fn narration_stem(slug: &str, script: &str, voice: Option<&str>) -> String {
    format!(
        "{slug}-{:016x}",
        fnv1a(&format!("{script}\x1f{}", voice.unwrap_or("")))
    )
}

/// Where one reading lives: `<app-data>/briefing-audio/p<profile>/` and a
/// filename that carries a hash of the WORDS and the voice. Same words +
/// voice = same file (reused), new summary or voice = a new one.
fn narration_file(
    app: &crate::AppHandle,
    profile_id: i64,
    category: &str,
    summary: &str,
    voice: Option<&str>,
) -> Result<(std::path::PathBuf, String), String> {
    let script = narration_script(category, summary);
    let slug = slugify(category);
    let stem = narration_stem(&slug, &script, voice);
    let path = audio_dir(app)?
        .join(format!("p{profile_id}"))
        .join(format!("{stem}.wav"));
    Ok((path, script))
}

fn narration_exists(path: &std::path::Path) -> bool {
    std::fs::metadata(path)
        .map(|m| m.len() > 44) // a 44-byte RIFF header is silence, not a reading
        .unwrap_or(false)
}

/// Synthesize one reading into `dir` unless this exact file is already there.
/// Returns `true` when it wrote the file (`false` = already spoken).
///
/// The synthesiser is a parameter so the warm-up can be tested without a real
/// engine (and without a Tauri app): everything else — the filename hash, the
/// lock, the `.part` rename, the pruning — is the production path.
fn write_reading(
    dir: &std::path::Path,
    slug: &str,
    script: &str,
    voice: Option<&str>,
    synth: &dyn Fn(&str, Option<&str>, &std::path::Path) -> Result<(), String>,
) -> Result<bool, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("narration dir: {e}"))?;
    let stem = narration_stem(slug, script, voice);
    let path = dir.join(format!("{stem}.wav"));
    if narration_exists(&path) {
        return Ok(false);
    }
    // Waits for a synthesis already in flight (a press arriving during the
    // warm-up), then re-checks: the file may have just been written.
    let _guard = acquire_narration_lock()?;
    if narration_exists(&path) {
        return Ok(false);
    }
    let part = dir.join(format!("{stem}.part.wav"));
    let _ = std::fs::remove_file(&part);
    match synth(script, voice, &part)
        .and_then(|()| std::fs::rename(&part, &path).map_err(|e| format!("narration file: {e}")))
    {
        Ok(()) => {}
        Err(e) => {
            // A failed run must never look like a finished reading.
            let _ = std::fs::remove_file(&part);
            return Err(e);
        }
    }
    prune_other_readings(dir, slug, &stem);
    Ok(true)
}

/// Keep one reading per category: a new summary or voice replaces the last.
/// Readings written before categories were consolidated were filed under a
/// `podcast-<category>` slug; those are swept here too, or they would sit on
/// disk forever.
fn prune_other_readings(dir: &std::path::Path, slug: &str, keep_stem: &str) {
    let prefix = format!("{slug}-");
    let legacy = format!("podcast-{prefix}");
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == format!("{keep_stem}.wav") {
            continue;
        }
        if name.starts_with(&prefix) || name.starts_with(&legacy) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Write every missing reading in `stubs` (`(category, summary)`), one at a
/// time. Returns how many files were written; a category whose exact words
/// are already spoken costs one metadata call and no synthesis.
fn warm_missing(
    dir: &std::path::Path,
    voice: Option<&str>,
    stubs: &[(String, String)],
    synth: &dyn Fn(&str, Option<&str>, &std::path::Path) -> Result<(), String>,
) -> usize {
    let mut written = 0;
    for (category, summary) in stubs {
        let script = narration_script(category, summary);
        let slug = slugify(category);
        match write_reading(dir, &slug, &script, voice, synth) {
            Ok(true) => written += 1,
            Ok(false) => {}
            Err(e) => eprintln!("[feed_briefing] narration for {category}: {e}"),
        }
    }
    written
}

/// Read a stored briefing aloud, reusing an identical earlier file.
///
/// The filename carries a hash of the script AND the chosen voice, so a new
/// summary — or a different voice in About — never plays yesterday's audio.
/// Older readings of the same category are removed once the new one lands.
/// No explicit `voice` means the one stored in the shell (the assistant's).
/// One reading per category: the summary already covers both sources, so
/// there is nothing to pick between.
pub fn narrate(
    app: &crate::AppHandle,
    store: &Store,
    profile_id: i64,
    category: &str,
    voice: Option<&str>,
) -> Result<BriefingNarration, String> {
    let category = category.trim();
    let digest = store
        .feed_digests_list(profile_id)?
        .into_iter()
        .find(|d| d.category == category)
        .ok_or_else(|| format!("no briefing stored for {category}"))?;
    let voice = voice
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .or_else(|| crate::tts::stored_voice(store));
    let (path, script) = narration_file(
        app,
        profile_id,
        &digest.category,
        &digest.summary,
        voice.as_deref(),
    )?;
    let dir = path
        .parent()
        .map(std::path::Path::to_path_buf)
        .ok_or_else(|| "narration path has no directory".to_string())?;
    let slug = slugify(&digest.category);
    let wrote = write_reading(
        &dir,
        &slug,
        &script,
        voice.as_deref(),
        &crate::tts::synthesize_to_file,
    )?;
    let cached = !wrote;
    Ok(BriefingNarration {
        category: digest.category,
        script,
        path: path.to_string_lossy().into_owned(),
        cached,
        voice,
        generated_ms: digest.generated_ms,
    })
}

/// Pre-generate the readings for stored briefings that have none yet.
///
/// Runs on its own thread once a refresh has written summaries, so the play
/// button finds the audio already on disk instead of waiting for a
/// synthesiser. The voice is the shell's stored choice (the assistant's) — the
/// same one the web layer passes on press — and a category whose exact words
/// are already spoken is skipped without touching an engine.
pub fn spawn_narration_warmup(app: crate::AppHandle, store: Arc<Store>, profile_id: i64) {
    std::thread::Builder::new()
        .name("briefing-narration".into())
        .spawn(move || {
            let voice = crate::tts::stored_voice(&store);
            let dir = match audio_dir(&app) {
                Ok(dir) => dir.join(format!("p{profile_id}")),
                Err(e) => {
                    eprintln!("[feed_briefing] narration warm-up: {e}");
                    return;
                }
            };
            // One card per category, so one reading per category.
            let digests: Vec<FeedDigest> = match store.feed_digests_list(profile_id) {
                Ok(digests) => digests,
                Err(e) => {
                    eprintln!("[feed_briefing] narration warm-up: {e}");
                    return;
                }
            };
            let stubs: Vec<(String, String)> = digests
                .into_iter()
                .map(|digest| (digest.category, digest.summary))
                .collect();
            let written = warm_missing(
                &dir,
                voice.as_deref(),
                &stubs,
                &crate::tts::synthesize_to_file,
            );
            if written > 0 {
                eprintln!("[feed_briefing] profile {profile_id}: {written} narration(s) prepared");
            }
        })
        .ok();
}

// ---------------------------------------------------------------------------
// Background scheduler
// ---------------------------------------------------------------------------

/// Refresh feeds and catch briefings up without a browser open. First pass a
/// minute after startup (the shell is busy reconciling recordings before
/// that), then every 15 minutes: a sync at most every 30 min, briefings only
/// when newer articles exist.
pub fn spawn_scheduler(store: Arc<Store>, app: crate::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(60));
        loop {
            run_due(&store, &app);
            std::thread::sleep(SCHEDULER_TICK);
        }
    });
}

fn run_due(store: &Arc<Store>, app: &crate::AppHandle) {
    let profiles = match store.profiles_list() {
        Ok(profiles) => profiles,
        Err(e) => {
            eprintln!("[feed_briefing] profile list failed: {e}");
            return;
        }
    };
    let ollama = crate::ollama::status();
    let can_summarize = ollama.reachable && ollama.model_installed;
    let catalog = crate::rss_catalog::catalog(app).ok();
    for profile in profiles {
        let subs = store.feeds_list(profile.id).unwrap_or_default();
        // A profile with no RSS feeds can still have podcast briefings.
        let shows = store.podcasts_list(profile.id).unwrap_or_default();
        if subs.is_empty() && shows.is_empty() {
            continue;
        }
        // One collection a day, in a quiet hour: a feed pull plus a model turn
        // per feed is night work, not something to repeat every half hour.
        let key = format!("feed_sync:{}", profile.id);
        let now = crate::store::now_ms();
        if crate::schedule::nightly_ready(store, &key) {
            // Articles only, then one summary per feed that has new stories.
            // The home page's TOPIC briefings are retired (it shows detected
            // entities), so the scheduled work is the feed sync and the
            // reader's per-feed summaries — never a topic digest nobody reads.
            let mut report = match sync(store, profile.id, catalog.as_deref()) {
                Ok(report) => report,
                Err(e) => RefreshReport {
                    errors: vec![e],
                    ..RefreshReport::default()
                },
            };
            crate::schedule::mark_daily(store, &key);
            if can_summarize {
                let (written, errors) = regenerate_feed_stale(
                    store,
                    profile.id,
                    None,
                    false,
                    FEED_SUMMARIES_NIGHTLY,
                );
                report.summaries += written;
                report.errors.extend(errors);
                if written > 0 {
                    // The model came back: drop the "not pulled/unreachable"
                    // note a previous tick may have left behind.
                    let _ = store.pref_set(&error_key(profile.id), "");
                }
            } else {
                // Articles still land; say why the summaries do not.
                let message = if ollama.reachable {
                    format!(
                        "The AI model {} is not pulled yet — run `ollama pull {}` for feed summaries",
                        ollama.model, ollama.model
                    )
                } else {
                    format!(
                        "Ollama is not reachable at {} — feed summaries pause until it runs",
                        ollama.url
                    )
                };
                let _ = store.pref_set(&error_key(profile.id), &message);
            }
            if !report.errors.is_empty() {
                eprintln!(
                    "[feed_briefing] profile {}: {} article(s), {} summary(ies), {} error(s): {}",
                    profile.id,
                    report.articles,
                    report.summaries,
                    report.errors.len(),
                    report.errors.join("; ")
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// RSS 2.0 / Atom parsing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct ParsedEnclosure {
    pub url: String,
    /// MIME type from `type="…"` (empty when the feed omits it).
    pub mime: String,
    /// Declared size in bytes, when the feed states one.
    pub length: Option<u64>,
}

#[derive(Debug, Default, Clone)]
pub struct ParsedItem {
    pub guid: String,
    pub title: String,
    pub link: String,
    pub description: String,
    pub content: String,
    pub published: String,
    pub categories: Vec<String>,
    /// `<enclosure>` / `<media:content>` — the podcast audio lives here.
    pub enclosures: Vec<ParsedEnclosure>,
    /// `<itunes:duration>` exactly as written (`3600` or `1:00:00`).
    pub duration: String,
    /// `dc:creator` / `author` / Atom `author/name`.
    pub author: String,
    /// Lead image from media:thumbnail, an image enclosure or itunes:image.
    pub image: String,
}

#[derive(Debug, Default)]
pub struct ParsedFeed {
    pub title: String,
    pub categories: Vec<String>,
    pub items: Vec<ParsedItem>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Field {
    Title,
    Link,
    Description,
    Content,
    Guid,
    Published,
    Category,
    Duration,
    Author,
}

/// Parse RSS 2.0 (`item`) or Atom (`entry`). Namespace prefixes are ignored
/// (`content:encoded`, `atom:link`), matching the browser parser.
pub fn parse_feed(xml: &str) -> Result<ParsedFeed, String> {
    use quick_xml::events::Event;

    let mut reader = quick_xml::Reader::from_reader(xml.as_bytes());
    let mut buf = Vec::new();
    let mut feed = ParsedFeed::default();
    let mut item: Option<ParsedItem> = None;
    let mut field: Option<Field> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = e.name();
                let raw = name.as_ref();
                // Namespace prefixes are stripped EXCEPT for `content:encoded`,
                // whose local name alone ("encoded") would never match.
                let local = if raw.eq_ignore_ascii_case("content:encoded")
                    || raw.eq_ignore_ascii_case("media:content")
                {
                    raw
                } else {
                    local_name(raw)
                };
                match local {
                    "item" | "entry" => item = Some(ParsedItem::default()),
                    "link" => {
                        read_link(e, item.as_mut());
                        if item.is_some() {
                            field = Some(Field::Link);
                        }
                    }
                    // Feeds commonly carry BOTH <title> and <itunes:title>
                    // (namespace prefixes are stripped, so both land here).
                    // Appending the second glued "Testing HardwareTesting
                    // Hardware" onto every episode (WHRO Innovation Now, bench
                    // 2026-10-21), so the first title wins.
                    "title" => {
                        let already = item.as_ref().is_some_and(|i| !i.title.trim().is_empty());
                        field = (!already).then_some(Field::Title);
                    }
                    "guid" | "id" => field = Some(Field::Guid),
                    "description" | "summary" => field = Some(Field::Description),
                    "content:encoded" | "content" => field = Some(Field::Content),
                    "pubDate" | "published" | "updated" | "date" => field = Some(Field::Published),
                    "duration" => field = Some(Field::Duration),
                    "creator" | "author" | "name" if item.is_some() => {
                        field = Some(Field::Author)
                    }
                    "thumbnail" | "image" => read_image(e, item.as_mut()),
                    "category" => {
                        read_category(e, item.as_mut());
                        field = Some(Field::Category);
                    }
                    "enclosure" => read_enclosure(e, item.as_mut()),
                    _ if matches!(local, "media:content") => read_enclosure(e, item.as_mut()),
                    _ => {}
                }
            }
            // Self-closing tags (`<link href="…"/>`) never open a text field.
            Ok(Event::Empty(ref e)) => {
                let name = e.name();
                let raw = name.as_ref();
                match local_name(raw) {
                    "link" => read_link(e, item.as_mut()),
                    "category" => read_category(e, item.as_mut()),
                    "thumbnail" | "image" => read_image(e, item.as_mut()),
                    "enclosure" => read_enclosure(e, item.as_mut()),
                    _ if raw.eq_ignore_ascii_case("media:content") => {
                        read_enclosure(e, item.as_mut())
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(ref t)) => {
                if let Some(kind) = field {
                    push_field(&mut feed, item.as_mut(), kind, t.as_ref());
                }
            }
            Ok(Event::CData(ref c)) => {
                if let Some(kind) = field {
                    push_field(&mut feed, item.as_mut(), kind, c.as_ref());
                }
            }
            Ok(Event::GeneralRef(ref r)) => {
                if let Some(kind) = field {
                    if let Some(ch) = resolve_entity(r.as_ref()) {
                        let mut tmp = [0u8; 4];
                        push_field(&mut feed, item.as_mut(), kind, ch.encode_utf8(&mut tmp));
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let name = e.name();
                let local = local_name(name.as_ref());
                if local == "item" || local == "entry" {
                    if let Some(done) = item.take() {
                        if !done.title.trim().is_empty() || !done.link.trim().is_empty() {
                            feed.items.push(done);
                        }
                    }
                }
                field = None;
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("feed parse error: {e}")),
            _ => {}
        }
        buf.clear();
    }

    Ok(feed)
}

fn local_name(name: &str) -> &str {
    match name.rfind(':') {
        Some(idx) => &name[idx + 1..],
        None => name,
    }
}

fn read_link(e: &quick_xml::events::BytesStart<'_>, item: Option<&mut ParsedItem>) {
    let Some(item) = item else { return };
    let mut href = String::new();
    let mut rel = String::new();
    for attr in e.attributes().flatten() {
        let key = local_name(attr.key.as_ref()).to_string();
        let value = attr.unescape_value().unwrap_or_default().into_owned();
        match key.as_str() {
            "href" => href = value,
            "rel" => rel = value,
            _ => {}
        }
    }
    if href.trim().is_empty() {
        return; // RSS <link>url</link> carries its URL as text
    }
    let rel = rel.trim().to_ascii_lowercase();
    if (rel.is_empty() || rel == "alternate") && item.link.trim().is_empty() {
        item.link = href.trim().to_string();
    }
}

fn read_enclosure(e: &quick_xml::events::BytesStart<'_>, item: Option<&mut ParsedItem>) {
    let Some(item) = item else { return };
    let mut url = String::new();
    let mut mime = String::new();
    let mut length = None;
    let mut medium = String::new();
    for attr in e.attributes().flatten() {
        let key = local_name(attr.key.as_ref());
        let value = attr.unescape_value().unwrap_or_default();
        match key {
            "url" => url = value.trim().to_string(),
            "type" => mime = value.trim().to_string(),
            "medium" => medium = value.trim().to_ascii_lowercase(),
            "length" => length = value.trim().parse::<u64>().ok(),
            _ => {}
        }
    }
    // A picture is the story's lead image, never a podcast audio enclosure.
    if medium == "image" || mime.to_ascii_lowercase().starts_with("image/") {
        if item.image.is_empty() && url.starts_with("http") {
            item.image = url;
        }
        return;
    }
    if !url.is_empty() {
        item.enclosures.push(ParsedEnclosure { url, mime, length });
    }
}

/// `<media:thumbnail url=…>` / `<itunes:image href=…>`; the first one wins.
fn read_image(e: &quick_xml::events::BytesStart<'_>, item: Option<&mut ParsedItem>) {
    let Some(item) = item else { return };
    if !item.image.is_empty() {
        return;
    }
    for attr in e.attributes().flatten() {
        if matches!(local_name(attr.key.as_ref()), "url" | "href") {
            let value = attr.unescape_value().unwrap_or_default();
            if value.trim().starts_with("http") {
                item.image = value.trim().to_string();
                return;
            }
        }
    }
}

/// First `<img src="…">` in an HTML body — the fallback lead image.
fn first_img_src(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find("<img") {
        let tag_start = from + i;
        let tag_end = lower[tag_start..].find('>').map(|j| tag_start + j)?;
        let tag = &html[tag_start..tag_end];
        let tag_lower = &lower[tag_start..tag_end];
        if let Some(p) = tag_lower.find(" src=") {
            let rest = &tag[p + 5..];
            let quote = rest.chars().next()?;
            if quote == '"' || quote == '\'' {
                if let Some(end) = rest[1..].find(quote) {
                    let url = rest[1..1 + end].trim();
                    // Tracking pixels and data: URIs are not artwork.
                    if url.starts_with("http") && !tag_lower.contains("width=\"1\"") {
                        return Some(url.to_string());
                    }
                }
            }
        }
        from = tag_end;
    }
    None
}

fn read_category(e: &quick_xml::events::BytesStart<'_>, item: Option<&mut ParsedItem>) {
    let Some(item) = item else { return };
    if let Some(term) = e
        .attributes()
        .flatten()
        .find(|a| local_name(a.key.as_ref()) == "term")
        .and_then(|a| a.unescape_value().ok())
    {
        let term = term.trim();
        if !term.is_empty() {
            item.categories.push(term.to_string());
        }
    }
}

fn push_field(feed: &mut ParsedFeed, item: Option<&mut ParsedItem>, kind: Field, text: &str) {
    let Some(item) = item else {
        // Channel-level fields (feed title / feed category) live outside items.
        if kind == Field::Title && feed.title.is_empty() {
            feed.title.push_str(text);
        } else if kind == Field::Category {
            let cat = text.trim();
            if !cat.is_empty() && !feed.categories.iter().any(|c| c == cat) {
                feed.categories.push(cat.to_string());
            }
        }
        return;
    };
    match kind {
        Field::Title => item.title.push_str(text),
        Field::Link => item.link.push_str(text),
        Field::Description => item.description.push_str(text),
        Field::Content => item.content.push_str(text),
        Field::Guid => item.guid.push_str(text),
        Field::Published => item.published.push_str(text),
        Field::Duration => item.duration.push_str(text),
        Field::Author => {
            // Atom nests <name> inside <author>; the first non-blank text wins.
            if item.author.is_empty() {
                item.author = text.trim().to_string();
            }
        }
        Field::Category => {
            let cat = text.trim().to_string();
            if !cat.is_empty() && !item.categories.iter().any(|c| c == &cat) {
                item.categories.push(cat);
            }
        }
    }
}

fn resolve_entity(raw: &str) -> Option<char> {
    let text = raw.trim();
    let text = text.strip_prefix('&').unwrap_or(text);
    let text = text.strip_suffix(';').unwrap_or(text);
    if let Some(num) = text.strip_prefix("#x").or_else(|| text.strip_prefix("#X")) {
        return u32::from_str_radix(num, 16).ok().and_then(char::from_u32);
    }
    if let Some(num) = text.strip_prefix('#') {
        return num.parse::<u32>().ok().and_then(char::from_u32);
    }
    Some(match text {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        _ => return None,
    })
}

/// Turn one parsed item into a stored row. `None` when there is no identity
/// at all (a title-less, link-less entry is noise).
pub fn article_from_item(
    feed_url: &str,
    provider: &str,
    category: &str,
    item: &ParsedItem,
    fetched_ms: i64,
) -> Option<FeedArticle> {
    let title = plain_text(&item.title);
    let link = item.link.trim();
    let guid = item.guid.trim();
    let identity = if !guid.is_empty() {
        guid
    } else if !link.is_empty() {
        link
    } else if !title.is_empty() {
        item.title.trim()
    } else {
        return None;
    };
    if title.is_empty() && link.is_empty() {
        return None;
    }
    let published = item.published.trim().to_string();
    let published_ms = parse_date_ms(&published).unwrap_or(fetched_ms);
    let body = if !item.content.trim().is_empty() {
        &item.content
    } else {
        &item.description
    };
    Some(FeedArticle {
        article_id: format!("{feed_url}#{}", truncate(identity, 300)),
        feed_url: feed_url.to_string(),
        provider: provider.trim().to_string(),
        category: category.to_string(),
        // Both are written by the topic classifier, not by the feed.
        topic: String::new(),
        title_local: None,
        title: if title.is_empty() {
            truncate(link, 200)
        } else {
            title
        },
        link: if link.is_empty() {
            None
        } else {
            Some(link.to_string())
        },
        published: if published.is_empty() {
            None
        } else {
            Some(published)
        },
        published_ms,
        excerpt: {
            let text = truncate(&strip_image_credit(&plain_text(body)), MAX_EXCERPT_CHARS);
            if text.is_empty() {
                None
            } else {
                Some(text)
            }
        },
        content_html: {
            let html = body.trim();
            if html.is_empty() {
                None
            } else {
                Some(truncate(html, MAX_CONTENT_CHARS))
            }
        },
        fetched_ms,
        image_url: if !item.image.is_empty() {
            Some(item.image.clone())
        } else {
            first_img_src(&item.content).or_else(|| first_img_src(&item.description))
        },
        author: {
            let a = plain_text(&item.author);
            if a.is_empty() { None } else { Some(truncate(&a, 120)) }
        },
        tags: item.categories.iter().take(8).cloned().collect::<Vec<_>>().join(", "),
    })
}

fn truncate(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let cut: String = text.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", cut.trim_end())
}

/// Drop trailing `(Image credit: …)`/`(Photo: …)` captions. They are credit
/// noise in a headline digest and eat the prompt's character budget.
fn strip_image_credit(text: &str) -> String {
    let mut out = text.to_string();
    loop {
        let lower = out.to_ascii_lowercase();
        let hit = ["(image credit:", "(photo:", "(credit:"]
            .iter()
            .filter_map(|marker| lower.find(marker))
            .min();
        let Some(start) = hit else { break };
        let Some(end) = out[start..].find(')').map(|i| start + i) else {
            break;
        };
        out.replace_range(start..=end, "");
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Strip HTML tags + decode the common entities, collapsing whitespace. Feed
/// descriptions carry escaped markup; the model (and the card) need prose.
pub fn plain_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut chars = html.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '<' => {
                in_tag = true;
                // A stray "<" in prose (e.g. "GDP < 2%") would swallow the
                // rest of the text; only treat it as a tag when a ">" follows.
                if !chars.clone().any(|c| c == '>') {
                    in_tag = false;
                    out.push('<');
                }
            }
            '>' if in_tag => {
                in_tag = false;
                out.push(' ');
            }
            '&' if !in_tag => {
                let mut entity = String::new();
                while let Some(next) = chars.peek() {
                    if *next == ';' || entity.len() > 10 {
                        break;
                    }
                    entity.push(*next);
                    chars.next();
                }
                if chars.peek() == Some(&';') {
                    chars.next();
                    match resolve_entity(&entity) {
                        Some(decoded) => out.push(decoded),
                        None => {
                            out.push('&');
                            out.push_str(&entity);
                            out.push(';');
                        }
                    }
                } else {
                    out.push('&');
                    out.push_str(&entity);
                }
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/// RFC 2822 (RSS `pubDate`) or RFC 3339/ISO 8601 (Atom) → epoch millis.
pub fn parse_date_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    // Year-first dates are RFC 3339; everything else (including a trailing
    // "GMT", which also contains a T) is RFC 2822.
    let looks_iso = s.len() > 10
        && s.as_bytes()[..4].iter().all(|b| b.is_ascii_digit())
        && s.as_bytes()[4] == b'-';
    if looks_iso {
        return parse_rfc3339(s).or_else(|| parse_rfc2822(s));
    }
    parse_rfc2822(s)
}

fn parse_rfc3339(s: &str) -> Option<i64> {
    let (date, rest) = s.split_once(['T', 't'])?;
    let (y, m, d) = parse_ymd(date)?;
    let (time, offset_min) = split_offset(rest);
    let (h, mi, sec) = parse_hms(time)?;
    let secs = days_from_civil(y, m, d) * 86_400 + h * 3600 + mi * 60 + sec - offset_min * 60;
    Some(secs * 1000)
}

fn parse_rfc2822(s: &str) -> Option<i64> {
    let cleaned = s.replace(',', " ");
    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    // [Weekday] D Mon YYYY HH:MM[:SS] [ZONE]
    let mut idx = 0;
    if tokens
        .first()
        .map(|t| t.chars().all(|c| c.is_ascii_alphabetic()) && t.len() == 3)
        .unwrap_or(false)
    {
        idx = 1;
    }
    let d: i64 = tokens.get(idx)?.parse().ok()?;
    let m = month_number(tokens.get(idx + 1)?)?;
    let y: i64 = tokens.get(idx + 2)?.parse().ok()?;
    let (h, mi, sec) = parse_hms(tokens.get(idx + 3)?)?;
    let offset_min = tokens
        .get(idx + 4)
        .and_then(|t| parse_offset(t))
        .unwrap_or(0);
    // Two-digit years are not worth guessing; require a sane range.
    if !(1970..=3000).contains(&y) {
        return None;
    }
    let secs = days_from_civil(y, m, d) * 86_400 + h * 3600 + mi * 60 + sec - offset_min * 60;
    Some(secs * 1000)
}

fn parse_ymd(date: &str) -> Option<(i64, i64, i64)> {
    let mut parts = date.split(['-', '/']);
    let y: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.split_whitespace().next()?.parse().ok()?;
    Some((y, m, d))
}

fn parse_hms(time: &str) -> Option<(i64, i64, i64)> {
    let mut parts = time.trim().split(':');
    let h: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let sec = parts
        .next()
        .map(|s| s.split('.').next().unwrap_or("0"))
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    Some((h, m, sec))
}

/// Split a time string into (hh:mm:ss, offset minutes east of UTC).
fn split_offset(rest: &str) -> (&str, i64) {
    let trimmed = rest.trim();
    if let Some(stripped) = trimmed
        .strip_suffix('Z')
        .or_else(|| trimmed.strip_suffix('z'))
    {
        return (stripped, 0);
    }
    // Offset after the time: ±hh:mm or ±hhmm.
    if let Some(pos) = trimmed.rfind(['+', '-']) {
        if pos > 0 {
            let (time, zone) = trimmed.split_at(pos);
            return (time, parse_offset(zone).unwrap_or(0));
        }
    }
    (trimmed, 0)
}

fn parse_offset(raw: &str) -> Option<i64> {
    let zone = raw.trim();
    match zone.to_ascii_uppercase().as_str() {
        "Z" | "GMT" | "UT" | "UTC" => return Some(0),
        "EST" => return Some(-300),
        "EDT" => return Some(-240),
        "CST" => return Some(-360),
        "CDT" => return Some(-300),
        "MST" => return Some(-420),
        "MDT" => return Some(-360),
        "PST" => return Some(-480),
        "PDT" => return Some(-420),
        _ => {}
    }
    let (sign, digits) = match zone.strip_prefix('+') {
        Some(rest) => (1, rest),
        None => (-1, zone.strip_prefix('-')?),
    };
    let digits: String = digits.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() < 3 {
        return None;
    }
    let (h, m) = if digits.len() == 4 {
        (
            digits[0..2].parse::<i64>().ok()?,
            digits[2..4].parse::<i64>().ok()?,
        )
    } else {
        (
            digits[0..1].parse::<i64>().ok()?,
            digits[1..3].parse::<i64>().ok()?,
        )
    };
    Some(sign * (h * 60 + m))
}

fn month_number(month: &str) -> Option<i64> {
    match month.trim().to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => month
            .trim()
            .parse::<i64>()
            .ok()
            .filter(|m| (1..=12).contains(m)),
    }
}

/// Days since 1970-01-01 (Howard Hinnant's civil-from-days inverse).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    // Parentheses matter: without them Rust divides only the `else` block.
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// UTC `YYYY-MM-DDTHH:MM:SSZ` from epoch millis (store's date strings).
pub fn iso_from_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = (if z >= 0 { z } else { z - 146_096 }) / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn items_carry_a_lead_image_author_and_tags() {
        let xml = r#"<rss version="2.0" xmlns:dc="d" xmlns:media="m"><channel><title>T</title>
<item><title>One</title><link>https://x.test/1</link><dc:creator>Jane Doe</dc:creator>
<category>Tech</category><category>AI</category>
<media:thumbnail url="https://x.test/a.jpg"/></item>
<item><title>Two</title><link>https://x.test/2</link>
<description><![CDATA[<p><img src="https://x.test/b.png" width="600"> text</p>]]></description></item>
<item><title>Three</title><link>https://x.test/3</link>
<enclosure url="https://x.test/c.jpg" type="image/jpeg" length="1"/></item>
</channel></rss>"#;
        let feed = parse_feed(xml).expect("parse");
        let rows: Vec<_> = feed
            .items
            .iter()
            .map(|i| article_from_item("f", "P", "News", i, 0).unwrap())
            .collect();
        assert_eq!(rows[0].image_url.as_deref(), Some("https://x.test/a.jpg"));
        assert_eq!(rows[0].author.as_deref(), Some("Jane Doe"));
        assert_eq!(rows[0].tags, "Tech, AI");
        assert_eq!(rows[1].image_url.as_deref(), Some("https://x.test/b.png"));
        assert_eq!(rows[2].image_url.as_deref(), Some("https://x.test/c.jpg"));
        assert!(feed.items[2].enclosures.is_empty());
    }

    const RSS: &str = r#"<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>NPR Topics: News</title>
    <category>News</category>
    <item>
      <title>Senate passes budget</title>
      <link>https://npr.test/story/1</link>
      <guid isPermaLink="false">npr-1</guid>
      <pubDate>Wed, 21 Oct 2026 12:34:56 GMT</pubDate>
      <description>&lt;p&gt;The Senate &amp;amp; House agreed.&lt;/p&gt;</description>
    </item>
    <item>
      <title><![CDATA[Storm warning <b>issued</b>]]></title>
      <link>https://npr.test/story/2</link>
      <pubDate>2026-10-21T08:00:00-07:00</pubDate>
      <category>Weather</category>
      <content:encoded><![CDATA[<p>A <em>big</em> storm.</p>]]></content:encoded>
    </item>
  </channel>
</rss>"#;

    const ATOM: &str = r#"<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>BBC News</title>
  <entry>
    <title>Markets rally</title>
    <link rel="alternate" href="https://bbc.test/business/1"/>
    <id>tag:bbc.test,2026:1</id>
    <published>2026-10-20T09:15:00Z</published>
    <summary>Stocks rose on Friday.</summary>
    <category term="Business"/>
  </entry>
</feed>"#;

    #[test]
    fn parses_rss_items_dates_and_content_encoded() {
        let feed = parse_feed(RSS).expect("parse rss");
        assert_eq!(feed.title, "NPR Topics: News");
        assert_eq!(feed.categories, vec!["News".to_string()]);
        assert_eq!(feed.items.len(), 2);

        let first = &feed.items[0];
        assert_eq!(first.guid, "npr-1");
        assert_eq!(first.title, "Senate passes budget");
        assert_eq!(first.link, "https://npr.test/story/1");
        assert_eq!(plain_text(&first.description), "The Senate & House agreed.");
        assert_eq!(
            parse_date_ms(&first.published),
            Some(1_792_586_096_000),
            "RFC 2822 GMT is epoch-stable (published = {:?})",
            first.published
        );

        let second = &feed.items[1];
        assert_eq!(second.categories, vec!["Weather".to_string()]);
        assert_eq!(plain_text(&second.title), "Storm warning issued");
        assert_eq!(plain_text(&second.content), "A big storm.");
        assert_eq!(
            parse_date_ms(&second.published),
            parse_date_ms("2026-10-21T15:00:00Z")
        );
    }

    #[test]
    fn a_second_title_element_never_concatenates() {
        // Podcast feeds carry <title> and <itunes:title> for the same item;
        // the local name is "title" for both, so an appending parser emitted
        // "Testing HardwareTesting Hardware" for every WHRO episode.
        let xml = r#"<rss><channel><title>Show</title><item>
            <title>Testing Hardware</title>
            <itunes:title>Testing Hardware</itunes:title>
            <guid>g1</guid>
            <enclosure url="https://cdn.test/a.mp3" type="audio/mpeg"/>
        </item></channel></rss>"#;
        let feed = parse_feed(xml).expect("parse");
        assert_eq!(feed.items[0].title, "Testing Hardware");
        assert_eq!(plain_text(&feed.items[0].title), "Testing Hardware");
    }

    #[test]
    fn parses_atom_entry_links_and_terms() {
        let feed = parse_feed(ATOM).expect("parse atom");
        assert_eq!(feed.title, "BBC News");
        let item = &feed.items[0];
        assert_eq!(item.title, "Markets rally");
        assert_eq!(item.link, "https://bbc.test/business/1");
        assert_eq!(item.guid, "tag:bbc.test,2026:1");
        assert_eq!(item.categories, vec!["Business".to_string()]);
        assert_eq!(
            parse_date_ms(&item.published),
            Some(1_792_487_700_000),
            "2026-10-20T09:15:00Z"
        );
    }

    #[test]
    fn article_id_is_stable_and_excerpt_is_prose() {
        let feed = parse_feed(RSS).expect("parse rss");
        let fetched = 1_800_000_000_000;
        let a = article_from_item(
            "https://npr.test/rss",
            "NPR",
            "News",
            &feed.items[0],
            fetched,
        )
        .expect("article");
        let b = article_from_item(
            "https://npr.test/rss",
            "NPR",
            "News",
            &feed.items[0],
            fetched + 5000,
        )
        .expect("article");
        assert_eq!(a.article_id, b.article_id, "re-fetch must update in place");
        assert!(a.article_id.starts_with("https://npr.test/rss#npr-1"));
        assert_eq!(a.excerpt.as_deref(), Some("The Senate & House agreed."));
        assert_eq!(a.category, "News");
        assert_eq!(a.provider, "NPR");

        // Undated items sort by fetch time, never fail to store.
        let mut undated = feed.items[0].clone();
        undated.published.clear();
        let c = article_from_item("https://npr.test/rss", "NPR", "News", &undated, fetched)
            .expect("article");
        assert_eq!(c.published_ms, fetched);
    }

    #[test]
    fn category_falls_back_to_feed_then_other() {
        let feed = parse_feed(RSS).expect("parse rss");
        // No catalog row, no catalog category: the feed's own <category> wins.
        assert_eq!(
            category_for(None, "https://npr.test/rss", "NPR", &feed),
            "News"
        );
        // No catalog row, no feed/item category: the provider names the group
        // (never a shared "Other" pile of unrelated outlets).
        let bare = ParsedFeed::default();
        assert_eq!(
            category_for(None, "https://x.test/rss", "X Blog", &bare),
            "X Blog"
        );
        assert_eq!(category_for(None, "https://x.test/rss", "", &bare), "Other");
    }

    #[test]
    fn plain_text_handles_stray_angle_brackets_and_entities() {
        assert_eq!(plain_text("GDP < 2% &amp; falling"), "GDP < 2% & falling");
        assert_eq!(plain_text("a&nbsp;&nbsp;b"), "a b");
        assert_eq!(plain_text("&#8217;quoted&#x2019;"), "’quoted’");
        assert_eq!(plain_text("<p>one</p>\n<p>two</p>"), "one two");
        assert_eq!(truncate("short", 10), "short");
        assert!(truncate("0123456789abcdef", 5).chars().count() <= 5);
    }

    /// The daily pass keys on the calendar day, and the stamp is stable for
    /// every timestamp inside it.
    #[test]
    fn day_stamp_is_one_stamp_per_utc_day() {
        // 2026-10-22T00:00:00Z and 23:59:59Z are the same day.
        assert_eq!(day_stamp(1_792_627_200_000), "2026-10-22");
        assert_eq!(day_stamp(1_792_627_200_000 + 86_399_000), "2026-10-22");
        assert_ne!(day_stamp(1_792_627_200_000 + 86_400_000), "2026-10-22");
        assert_eq!(briefing_day_key(7), "feed_briefing_day:7");
    }

    #[test]
    fn briefing_prompt_is_bounded_and_names_the_topic() {
        let articles: Vec<FeedArticle> = (0..40)
            .map(|i| FeedArticle {
                article_id: format!("id{i}"),
                feed_url: "https://example.test/rss".into(),
                provider: "Example".into(),
                category: "News".into(),
                topic: "Business".into(),
                title_local: None,
                title: format!("Headline {i}"),
                link: None,
                published: None,
                published_ms: 0,
                excerpt: Some("x".repeat(400)),
                content_html: None,
                fetched_ms: 0,
                image_url: None,
                author: None,
                tags: String::new(),
            })
            .collect();
        let material = CategoryMaterial {
            category: "News".into(),
            articles,
            episodes: Vec::new(),
        };
        let input = briefing_prompt("News", &material, &HomeContext::default());
        let prompt = input.prompt;
        assert!(prompt.starts_with("Topic: News\n"));
        assert!(prompt.len() <= MAX_PROMPT_CHARS + 200);
        assert!(prompt.contains("[Example] Headline 0"));
        assert!(prompt.contains("News stories (newest first):"));
        // No podcast half when the category has no transcribed episodes.
        assert!(!prompt.contains("Podcast episodes"));
        assert!(input.sources.is_empty(), "an article carries no minutes");
    }

    #[test]
    fn image_credits_are_stripped_from_excerpts() {
        assert_eq!(
            strip_image_credit("The Senate agreed. (Image credit: Saul Loeb/AFP via Getty Images)"),
            "The Senate agreed."
        );
        assert_eq!(
            strip_image_credit("A story. (Photo: AP) More text."),
            "A story. More text."
        );
        assert_eq!(strip_image_credit("No credits here"), "No credits here");
    }

    #[test]
    fn iso_round_trips_through_the_date_parser() {
        let ms = 1_792_586_096_000;
        let iso = iso_from_ms(ms);
        assert_eq!(iso, "2026-10-21T12:34:56Z");
        assert_eq!(parse_date_ms(&iso), Some(ms));
    }

    /// The reading opens like a newscaster, keeps the summary's own words in
    /// the lead, turns each headline into a sentence and attributes it to its
    /// outlet instead of reading a parenthesis aloud.
    #[test]
    fn narration_script_reads_like_a_newscaster() {
        let script = narration_script(
            "Technology",
            "Chip makers had a good week, and two platforms merged.\n\
- Nvidia posts record revenue (The Verge)\n\
- 2. Regulators open a probe (Reuters)",
        );
        assert!(
            script.starts_with("In the latest technology news, Chip makers had a good week, and two platforms merged."),
            "{script}"
        );
        assert!(
            script.contains("Nvidia posts record revenue, according to The Verge."),
            "{script}"
        );
        assert!(
            script.contains("Regulators open a probe, according to Reuters."),
            "{script}"
        );
        assert!(
            script.ends_with("That's today's technology briefing."),
            "{script}"
        );
        // Nothing that only makes sense on screen survives into the audio.
        assert!(!script.contains("(The Verge)"), "{script}");
        assert!(!script.contains("**"), "{script}");
    }

    #[test]
    fn narration_script_says_movie_news_not_movies_news() {
        let script = narration_script("Movies", "A sequel opened big.");
        assert!(
            script.starts_with("In the latest movie news, A sequel opened big."),
            "{script}"
        );
        assert!(!script.contains("movies news"), "{script}");
    }

    #[test]
    fn narration_script_does_not_double_sentence_punctuation() {
        let script = narration_script("Science", "The launch worked!");
        assert!(
            script.starts_with("In the latest science news, The launch worked! That's today's"),
            "{script}"
        );
        assert!(!script.contains("!."), "{script}");
    }

    #[test]
    fn narration_script_keeps_acronyms_and_survives_an_empty_summary() {
        let script = narration_script("AI", "Models got cheaper.");
        assert!(script.starts_with("In the latest AI news,"), "{script}");
        assert!(script.ends_with("That's today's AI briefing."), "{script}");
        // A whitespace-only summary still produces a playable script.
        let empty = narration_script("News", "   \n\n");
        assert!(
            empty.starts_with("In the latest news, here is your briefing."),
            "{empty}"
        );
        assert!(empty.len() > 20, "{empty}");
    }

    /// The warm-up a refresh spawns actually writes the audio for every new
    /// summary, skips what is already spoken, and re-reads a category when the
    /// voice changed. Driven with a fake synthesiser: everything else is the
    /// production path (hash, lock, `.part` rename, pruning).
    #[test]
    fn narration_warmup_writes_each_reading_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir =
            std::env::temp_dir().join(format!("thedorey-narration-warm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let stubs = vec![
            ("News".to_string(), "The budget passed.".to_string()),
            ("Movies".to_string(), "A sequel opened big.".to_string()),
        ];
        let calls = AtomicUsize::new(0);
        let synth = |script: &str, voice: Option<&str>, part: &std::path::Path| {
            calls.fetch_add(1, Ordering::SeqCst);
            let body = format!("RIFF....WAVE{script}|{voice:?}|{}", "x".repeat(64));
            std::fs::write(part, body).map_err(|e| e.to_string())
        };

        assert_eq!(warm_missing(&dir, None, &stubs, &synth), 2);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // The next refresh finds both files: no engine runs, nothing rewritten.
        assert_eq!(warm_missing(&dir, None, &stubs, &synth), 0);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // A new voice is a new reading of the same words.
        assert_eq!(
            warm_missing(&dir, Some("Microsoft Zira Desktop"), &stubs, &synth),
            2
        );
        assert_eq!(calls.load(Ordering::SeqCst), 4);
        // A reading written before categories were consolidated lived under a
        // `podcast-<category>` slug; the category's own reading sweeps it.
        std::fs::write(
            dir.join("podcast-news-00000000deadbeef.wav"),
            b"RIFF....WAVEold",
        )
        .expect("legacy reading");
        assert_eq!(warm_missing(&dir, None, &stubs, &synth), 2);
        assert_eq!(calls.load(Ordering::SeqCst), 6);

        let files: Vec<String> = std::fs::read_dir(&dir)
            .expect("cache dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            files.iter().filter(|name| name.ends_with(".wav")).count(),
            2,
            "one reading per category, old voice and legacy file pruned: {files:?}"
        );
        assert!(
            files.iter().any(|name| name.starts_with("news-")),
            "the category's reading is still there: {files:?}"
        );
        assert!(
            !files.iter().any(|name| name.starts_with("podcast-")),
            "the pre-consolidation reading is gone: {files:?}"
        );
        assert!(
            !files.iter().any(|name| name.ends_with(".part.wav")),
            "no half-written reading survives: {files:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Filenames are per category and stable, and a different voice must not
    /// reuse the previous reading.
    #[test]
    fn narration_slugs_and_voice_hashes_do_not_collide() {
        assert_eq!(slugify("Technology"), "technology");
        assert_eq!(slugify("Tech / AI"), "tech-ai");
        assert_eq!(slugify("  "), "briefing");
        assert_eq!(spoken_category("Tech / AI"), "tech and ai");
        assert_eq!(spoken_category("News"), "news");
        // Topic labels are attributive: "In the latest movie news".
        assert_eq!(spoken_category("Movies"), "movie");
        assert_eq!(spoken_category("Cars"), "car");
        assert_eq!(spoken_category("Console Video Games"), "console video game");
        assert_eq!(spoken_category("Business"), "business");
        assert_eq!(spoken_category("Economics"), "economics");
        let base = format!("{}\x1f{}", "script", "Microsoft Zira Desktop");
        let other = format!("{}\x1f{}", "script", "Microsoft David Desktop");
        assert_ne!(fnv1a(&base), fnv1a(&other));
        assert_eq!(fnv1a(&base), fnv1a(&base));
        // The file stem is the cache key: same words + voice reuses the file,
        // a re-summarized briefing does not.
        let stem = narration_stem("news", "In the latest news, one.", None);
        assert_eq!(
            stem,
            narration_stem("news", "In the latest news, one.", None)
        );
        assert_ne!(
            stem,
            narration_stem("news", "In the latest news, two.", None)
        );
        assert_ne!(
            stem,
            narration_stem("news", "In the latest news, one.", Some("Alex"))
        );
    }

    // -----------------------------------------------------------------------
    // Podcast briefings
    // -----------------------------------------------------------------------

    fn catalog_row(
        id: i64,
        url: &str,
        kind: &str,
        category_id: i64,
    ) -> crate::rss_catalog::FeedRow {
        crate::rss_catalog::FeedRow {
            id,
            feed_url: url.into(),
            site_url: None,
            feed_title: Some(format!("Row {id}")),
            feed_description: None,
            logo_url: None,
            category_id: Some(category_id),
            fetch_status: String::new(),
            feed_language: None,
            itunes_author: None,
            explicit: None,
            medium: None,
            feed_generator: None,
            feed_item_count: None,
            last_fetched: None,
            last_error: None,
            kind: kind.into(),
            popularity: None,
        }
    }

    /// A catalog where the same URL is a curated news feed AND a podcast, which
    /// is the case that used to file a show under its news category.
    fn podcast_catalog() -> crate::rss_catalog::Catalog {
        crate::rss_catalog::Catalog::from_snapshots(vec![crate::rss_catalog::Snapshot {
            generated: "test".into(),
            source: "test".into(),
            categories: vec![
                crate::rss_catalog::CategoryRow {
                    id: 7,
                    name: "News".into(),
                },
                crate::rss_catalog::CategoryRow {
                    id: 10_001,
                    name: "Technology".into(),
                },
            ],
            feeds: vec![
                catalog_row(1, "https://npr.test/rss", "feed", 7),
                catalog_row(2, "https://npr.test/rss", "podcast", 10_001),
            ],
        }])
    }

    fn podcast_episode(id: &str, show: &str, published_ms: i64) -> PodcastEpisode {
        PodcastEpisode {
            episode_id: id.into(),
            feed_url: format!("https://{}.test/rss", show.to_lowercase().replace(' ', "-")),
            podcast_title: show.into(),
            title: format!("Episode {id}"),
            link: Some(format!("https://{}.test/{id}", show.to_lowercase())),
            audio_url: Some("https://cdn.test/a.mp3".into()),
            published: None,
            published_ms,
            duration_seconds: Some(1800),
            file_path: None,
            download_state: crate::podcast_ai::DOWNLOAD_DONE.into(),
            download_error: None,
            bytes: Some(1_000),
            transcript_state: crate::podcast_ai::TRANSCRIPT_DONE.into(),
            transcript_error: None,
            transcript_chars: Some(5_000),
            summary: None,
            summary_model: None,
            summarized_ms: None,
            chapters: None,
            chapters_ms: None,
            wanted: true,
            requested: false,
            updated_ms: published_ms,
            topic: String::new(),
        }
    }

    fn podcast_store() -> (std::path::PathBuf, Store) {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-podcast-brief-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("cache dir");
        let store = Store::open(&dir.join("test.sqlite")).expect("open store");
        (dir, store)
    }

    /// The classifier's labels fold onto the closed topic set, so "tech" and
    /// "Technology " cannot open a second card — and anything invented lands in
    /// one honest card instead of a card per model whim.
    #[test]
    fn topic_labels_fold_onto_the_closed_set() {
        assert_eq!(normalize_topic("Technology"), Some("Technology"));
        assert_eq!(normalize_topic("tech"), Some("Technology"));
        assert_eq!(normalize_topic(" TECHNOLOGY "), Some("Technology"));
        assert_eq!(
            normalize_topic("Science and Health"),
            Some("Science & Health")
        );
        assert_eq!(normalize_topic("local news"), Some("Local"));
        assert_eq!(normalize_topic("Top stories"), Some(DEFAULT_TOPIC));
        // A company name is not a bucket: it is the model's job to say which
        // one it belongs to, which is what keeps the table out of the code.
        assert_eq!(normalize_topic("Nvidia"), None);
        assert_eq!(normalize_topic(""), None);

        // The answer is read even when the model fences it or sends a bare
        // array; entries missing an id are dropped, not guessed at.
        let fenced =
            "```json\n{\"items\":[{\"id\":\"a\",\"topic\":\"Technology\",\"title\":\"Chips\"},\
            {\"id\":\"b\",\"topic\":\"Sports\"}]}\n```";
        let parsed = parse_classification(fenced);
        assert_eq!(parsed.len(), 2, "{parsed:?}");
        assert_eq!(
            parsed[0],
            (
                "a".to_string(),
                "Technology".to_string(),
                Some("Chips".to_string())
            )
        );
        assert_eq!(parsed[1].2, None, "no translation offered is not one");
        assert!(parse_classification("no json here").is_empty());
        assert!(parse_classification("[{\"topic\":\"Sports\"}]").is_empty());
    }

    /// The prompt must carry what the model needs to tell International from
    /// National from Local, and the language everything comes back in.
    #[test]
    fn the_classifier_prompt_names_the_home_and_the_language() {
        let ctx = HomeContext {
            language: "es-MX".into(),
            language_label: "Spanish".into(),
            country: "Mexico".into(),
            postal: "06700".into(),
        };
        let lines = vec![(
            "id1".to_string(),
            classify_item_line(
                "id1",
                "El Universal",
                "Nvidia sube",
                Some("Las acciones subieron."),
            ),
        )];
        let prompt = classify_prompt(&ctx, &lines);
        assert!(
            prompt.contains("Target language: Spanish (es-MX)"),
            "{prompt}"
        );
        assert!(
            prompt.contains("Home: Mexico, postal code 06700"),
            "{prompt}"
        );
        assert!(
            prompt.contains("id=id1 | [El Universal] Nvidia sube"),
            "{prompt}"
        );
        // Without a known country the prompt says so rather than guessing one.
        let unknown = classify_prompt(&HomeContext::default(), &lines);
        assert!(unknown.contains("Home: unknown"), "{unknown}");
        assert!(unknown.contains("the user's language"), "{unknown}");
    }

    #[test]
    fn podcast_groups_keep_only_transcribed_episodes_of_the_window() {
        let (dir, store) = podcast_store();
        let now = 1_800_000_000_000;
        let episodes = vec![
            podcast_episode("newest", "NPR", now - 3_600_000),
            podcast_episode("older", "NPR", now - 48 * 3_600_000),
            podcast_episode("too-old", "NPR", now - 10 * 24 * 3_600_000),
            {
                let mut pending = podcast_episode("pending", "NPR", now - 7_200_000);
                pending.transcript_state = crate::podcast_ai::TRANSCRIPT_PENDING.into();
                pending
            },
        ];
        store
            .podcast_episodes_upsert(1, &episodes)
            .expect("store episodes");
        // Discovery only records the episode; the transcript stage is what
        // makes it material for a briefing.
        for id in ["newest", "older", "too-old"] {
            store
                .podcast_episode_transcript(
                    1,
                    id,
                    crate::podcast_ai::TRANSCRIPT_DONE,
                    Some(5_000),
                    None,
                )
                .expect("mark transcribed");
        }

        // Episodes are filed by the classifier, not by their show's catalog
        // category; both transcribed ones share a topic here.
        store
            .podcast_episode_topics_set(
                1,
                &[
                    ("newest".to_string(), "Technology".to_string()),
                    ("older".to_string(), "Technology".to_string()),
                ],
            )
            .expect("file topics");
        let groups = podcast_groups(&store, 1, now - PODCAST_WINDOW_HOURS * 3_600_000);
        assert_eq!(groups.len(), 1);
        let (category, list) = &groups[0];
        assert_eq!(category, "Technology");
        let ids: Vec<&str> = list.iter().map(|e| e.episode_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["newest", "older"],
            "newest first, completed transcripts only, inside the window"
        );
        // The card shows what the summary covers: the same grouping.
        let status = status(&store, 1, Some(&podcast_catalog())).expect("status");
        assert!(
            status.categories.is_empty(),
            "no digest written yet: {status:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_digest_with_nothing_new_is_kept_and_a_ghost_is_pruned() {
        let (dir, store) = podcast_store();
        let now = 1_800_000_000_000;
        store
            .podcast_episodes_upsert(1, &[podcast_episode("one", "NPR", now - 3_600_000)])
            .expect("store episodes");
        store
            .podcast_episode_transcript(
                1,
                "one",
                crate::podcast_ai::TRANSCRIPT_DONE,
                Some(5_000),
                None,
            )
            .expect("mark transcribed");
        // The classifier files the episode; its topic is the card key.
        store
            .podcast_episode_topics_set(1, &[("one".to_string(), "Technology".to_string())])
            .expect("file topic");
        for (category, generated_ms) in [("Technology", now), ("Gone Show", now)] {
            store
                .feed_digest_put(
                    1,
                    &FeedDigest {
                        category: category.into(),
                        summary: "Both shows covered the chip shortage.".into(),
                        providers: vec!["NPR".into()],
                        article_count: 0,
                        episode_count: 1,
                        model: Some("test".into()),
                        window_hours: PODCAST_WINDOW_HOURS,
                        generated_ms,
                        sources: Vec::new(),
                    },
                )
                .expect("store digest");
        }

        // Nothing transcribed since the stored summary and no model in this
        // test: the pass must keep the live card, drop the unsubscribed show's
        // card, and write nothing.
        let (written, errors) = regenerate_stale(&store, 1, Some(&podcast_catalog()), None, false);
        assert_eq!(written, 0, "errors: {errors:?}");
        let remaining: Vec<String> = store
            .feed_digests_list(1)
            .expect("digests")
            .into_iter()
            .map(|d| d.category)
            .collect();
        assert_eq!(remaining, vec!["Technology".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One category is ONE briefing: an outlet's story and a show's transcript
    /// about the same topic land on one card, which names both sources.
    #[test]
    fn one_category_merges_articles_and_transcripts() {
        let (dir, store) = podcast_store();
        let now = crate::store::now_ms();
        store
            .feed_articles_upsert(
                1,
                &[FeedArticle {
                    article_id: "https://npr.test/rss#n1".into(),
                    feed_url: "https://npr.test/rss".into(),
                    provider: "NPR".into(),
                    category: "Technology".into(),
                    topic: String::new(),
                    title_local: None,
                    title: "Chip prices fall".into(),
                    link: None,
                    published: None,
                    published_ms: now - 3_600_000,
                    excerpt: Some("Prices fell.".into()),
                    content_html: None,
                    fetched_ms: now - 3_600_000,
                    image_url: None,
                    author: None,
                    tags: String::new(),
                }],
            )
            .expect("store articles");
        // The show is catalogued under Technology too, so both sources meet.
        store
            .podcast_episodes_upsert(1, &[podcast_episode("one", "NPR", now - 7_200_000)])
            .expect("store episodes");
        store
            .podcast_episode_transcript(
                1,
                "one",
                crate::podcast_ai::TRANSCRIPT_DONE,
                Some(5_000),
                None,
            )
            .expect("mark transcribed");

        // Both sources carry the SAME topic, so they meet on one card.
        store
            .feed_article_topics_set(
                1,
                &[(
                    "https://npr.test/rss#n1".to_string(),
                    "Technology".to_string(),
                    None,
                )],
            )
            .expect("file article topic");
        store
            .podcast_episode_topics_set(1, &[("one".to_string(), "Technology".to_string())])
            .expect("file episode topic");
        let material = topic_material(&store, 1, Some(&podcast_catalog())).expect("material");
        assert_eq!(material.len(), 1, "{material:?}");
        assert_eq!(material[0].category, "Technology");
        assert_eq!(material[0].articles.len(), 1);
        assert_eq!(material[0].episodes.len(), 1);
        assert_eq!(material[0].source(), "mixed");

        store
            .feed_digest_put(
                1,
                &FeedDigest {
                    category: "Technology".into(),
                    summary: "Chips got cheaper and the fabs are booked.".into(),
                    providers: vec!["NPR".into()],
                    article_count: 1,
                    episode_count: 1,
                    model: Some("test".into()),
                    window_hours: PODCAST_WINDOW_HOURS,
                    generated_ms: now,
                    sources: vec![BriefingEpisodeSource {
                        episode_id: "one".into(),
                        spans: vec![BriefingSpan {
                            start_seconds: 240,
                            end_seconds: 420,
                        }],
                    }],
                },
            )
            .expect("digest");

        // The card reads from that same grouping: one card, both sources.
        let status = status(&store, 1, Some(&podcast_catalog())).expect("status");
        assert_eq!(status.categories.len(), 1, "{status:?}");
        let card = &status.categories[0];
        assert_eq!(card.source, "mixed");
        assert_eq!(card.article_count, 1);
        assert_eq!(card.episode_count, 1);
        assert_eq!(card.providers, vec!["NPR".to_string()]);
        assert_eq!(card.shows, vec!["NPR".to_string()]);
        assert_eq!(card.articles[0].title, "Chip prices fall");
        assert_eq!(card.episodes[0].title, "Episode one");
        // The card says which minutes of the episode the summary read.
        assert_eq!(card.episodes[0].minutes.as_deref(), Some("4:00–7:00"));
        assert!(
            card.narration.contains("In the latest technology news"),
            "{}",
            card.narration
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_podcast_prompt_names_the_topic_the_show_and_the_transcript() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-podcast-prompt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("cache dir");
        let audio = dir.join("episode.m4a");
        std::fs::write(&audio, b"not really audio").expect("audio file");
        std::fs::write(
            audio.with_extension("txt"),
            "[00:00.000] Welcome to the show.\n[01:30.000] Fabs are booked out.\n",
        )
        .expect("transcript sidecar");

        let mut episode = podcast_episode("one", "Hardware Hour", 1_800_000_000_000);
        episode.file_path = Some(audio.to_string_lossy().into_owned());
        episode.summary = Some("Fabs are booked out.".into());
        let material = CategoryMaterial {
            category: "Technology".into(),
            articles: Vec::new(),
            episodes: vec![episode.clone()],
        };
        let prompt = briefing_prompt("Technology", &material, &HomeContext::default()).prompt;
        assert!(prompt.starts_with("Topic: Technology"), "{prompt}");
        assert!(
            prompt.contains("Podcast episodes (newest first):"),
            "{prompt}"
        );
        assert!(prompt.contains("[Hardware Hour] Episode one"), "{prompt}");
        assert!(
            prompt.contains("Episode summary: Fabs are booked out."),
            "{prompt}"
        );
        assert!(
            prompt.contains("Transcript: [0:00] Welcome to the show."),
            "{prompt}"
        );
        // A podcast-only category has no news half at all.
        assert!(!prompt.contains("News stories"), "{prompt}");

        // Bounded even with a backlog of long episodes.
        let material = CategoryMaterial {
            category: "Technology".into(),
            articles: Vec::new(),
            episodes: (0..40)
                .map(|i| {
                    let mut e = episode.clone();
                    e.episode_id = format!("e{i}");
                    e
                })
                .collect(),
        };
        let prompt = briefing_prompt("Technology", &material, &HomeContext::default()).prompt;
        assert!(
            prompt.chars().count() < MAX_PODCAST_PROMPT_CHARS + PODCAST_EPISODE_CHARS + 400,
            "prompt grew to {} chars",
            prompt.chars().count()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_episode_title_scopes_its_transcript_to_the_minutes_it_discusses() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-podcast-topic-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("cache dir");
        let audio = dir.join("episode.m4a");
        std::fs::write(&audio, b"not really audio").expect("audio file");
        std::fs::write(
            audio.with_extension("txt"),
            "[00:00.000] We open with the weather and the traffic.\n\
             [01:00.000] Still the weather.\n\
             [02:00.000] More weather talk.\n\
             [03:00.000] Weather again.\n\
             [04:00.000] Changing the subject now.\n\
             [05:00.000] Fabs are booked out for a year.\n\
             [06:00.000] And on to something else.\n\
             [07:00.000] The weather returns.\n",
        )
        .expect("transcript sidecar");

        let mut episode = podcast_episode("one", "Hardware Hour", 1_800_000_000_000);
        episode.title = "Fabs, tariffs and a new foundry".into();
        episode.file_path = Some(audio.to_string_lossy().into_owned());
        let material = CategoryMaterial {
            category: "Technology".into(),
            articles: Vec::new(),
            episodes: vec![episode],
        };
        let input = briefing_prompt("Technology", &material, &HomeContext::default());
        let prompt = &input.prompt;

        assert!(
            prompt.contains("Transcript (the minutes where the title's topics are discussed):"),
            "{prompt}"
        );
        assert!(
            prompt.contains("[5:00] Fabs are booked out for a year."),
            "{prompt}"
        );
        // The unrelated minutes are NOT in the prompt, so the card cannot
        // stitch them into a claim the episode never made.
        assert!(!prompt.contains("Weather again"), "{prompt}");
        assert!(!prompt.contains("The weather returns"), "{prompt}");
        // And the digest records exactly those minutes for the card.
        assert_eq!(input.sources.len(), 1, "one episode contributed");
        assert_eq!(input.sources[0].episode_id, "one");
        assert_eq!(
            input.sources[0].spans,
            vec![BriefingSpan {
                start_seconds: 240,
                end_seconds: 420
            }]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A show-number title names no subject, so the episode's own chapter
    /// titles decide which minutes are briefed — and the card records them.
    #[test]
    fn an_episode_whose_title_names_nothing_is_scoped_by_its_chapters() {
        let dir =
            std::env::temp_dir().join(format!("thedorey-podcast-chapters-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("cache dir");
        let audio = dir.join("episode.m4a");
        std::fs::write(&audio, b"not really audio").expect("audio file");
        std::fs::write(
            audio.with_extension("txt"),
            "[00:00.000] We open with the weather and the traffic.\n\
             [01:00.000] Still the weather.\n\
             [02:00.000] More weather talk.\n\
             [03:00.000] Weather again.\n\
             [04:00.000] Changing the subject now.\n\
             [05:00.000] The security fiasco is spreading.\n\
             [06:00.000] OpenAI answered today.\n\
             [07:00.000] And on to something else.\n\
             [08:00.000] The weather returns.\n",
        )
        .expect("transcript sidecar");

        let mut episode = podcast_episode("one", "Hardware Hour", 1_800_000_000_000);
        episode.title = "TWiT 1103".into();
        episode.file_path = Some(audio.to_string_lossy().into_owned());
        episode.chapters = Some(vec![
            crate::store::PodcastChapter {
                start_seconds: 0,
                title: "OpenAI's Security Fiasco".into(),
            },
            crate::store::PodcastChapter {
                start_seconds: 300,
                title: "Housekeeping".into(),
            },
        ]);
        let material = CategoryMaterial {
            category: "Technology".into(),
            articles: Vec::new(),
            episodes: vec![episode],
        };
        let input = briefing_prompt("Technology", &material, &HomeContext::default());

        assert!(
            input.prompt.contains(
                "Transcript (the minutes where the episode's chapter topics are discussed):"
            ),
            "{}",
            input.prompt
        );
        assert!(
            input.prompt.contains("[5:00] The security fiasco"),
            "{}",
            input.prompt
        );
        assert!(
            !input.prompt.contains("The weather returns"),
            "{}",
            input.prompt
        );
        assert_eq!(
            input.sources[0].spans,
            vec![BriefingSpan {
                start_seconds: 240,
                end_seconds: 480
            }]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_feed_summary_belongs_to_its_own_feed_and_dies_with_the_subscription() {
        let (dir, store) = podcast_store();
        let now = crate::store::now_ms();
        let sub = |url: &str, title: &str| FeedSubscription {
            feed_url: url.into(),
            title: title.into(),
            site_url: None,
            logo_url: None,
            description: None,
            subscribed_at: "2026-01-01T00:00:00Z".into(),
            last_fetched_at: None,
            latest_item_date: None,
            last_read_at: None,
        };
        store
            .feed_sub(1, &sub("https://daily.test/rss", "Daily Planet"))
            .expect("subscribe");
        store
            .feed_sub(1, &sub("https://gone.test/rss", "Gone Weekly"))
            .expect("subscribe");
        let article = |feed: &str, id: &str, title: &str| FeedArticle {
            article_id: format!("{feed}#{id}"),
            feed_url: feed.into(),
            provider: "Daily Planet".into(),
            category: "News".into(),
            title: title.into(),
            topic: String::new(),
            title_local: None,
            link: None,
            published: None,
            published_ms: now - 60_000,
            excerpt: Some("The council voted to fund the bridge.".into()),
            content_html: None,
            fetched_ms: now,
            image_url: None,
            author: None,
            tags: String::new(),
        };
        store
            .feed_articles_upsert(
                1,
                &[
                    article("https://daily.test/rss", "a1", "Council votes on bridge"),
                    article("https://gone.test/rss", "b1", "A story somewhere"),
                ],
            )
            .expect("store articles");
        for (url, title) in [
            ("https://daily.test/rss", "Daily Planet"),
            ("https://gone.test/rss", "Gone Weekly"),
        ] {
            store
                .feed_summary_put(
                    1,
                    &FeedSummary {
                        feed_url: url.into(),
                        provider: title.into(),
                        summary: "One story about a bridge.".into(),
                        article_count: 1,
                        model: Some("test".into()),
                        generated_ms: now,
                        newest_ms: now - 60_000,
                    },
                )
                .expect("store summary");
        }

        // A renamed subscription shows its CURRENT name, and a feed that was
        // unsubscribed leaves no summary behind.
        store.feed_unsub(1, "https://gone.test/rss").expect("unsubscribe");
        store
            .feed_sub(1, &sub("https://daily.test/rss", "Daily Planet (Renamed)"))
            .expect("rename");
        let rows = feed_summaries(&store, 1).expect("summaries");
        assert_eq!(rows.len(), 1, "the unsubscribed feed's card is gone");
        assert_eq!(rows[0].provider, "Daily Planet (Renamed)");

        // The prompt names the publication and carries only ITS stories.
        let articles = store
            .feed_articles_for_feed(1, "https://daily.test/rss", 0, 10)
            .expect("articles");
        assert_eq!(articles.len(), 1, "the other feed's story is not in it");
        let prompt = feed_prompt("Daily Planet", &articles, &HomeContext::default());
        assert!(prompt.contains("Publication: Daily Planet"), "{prompt}");
        assert!(prompt.contains("Council votes on bridge"), "{prompt}");
        assert!(prompt.contains("The council voted"), "{prompt}");
        assert!(!prompt.contains("A story somewhere"), "{prompt}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// What a card would actually be written from, on real data: point
    /// THEDOREY_LIVE_DB at a COPY of the app database and THEDOREY_LIVE_TOPIC
    /// at one of its topics (optionally THEDOREY_LIVE_MODEL), then
    ///
    ///   cargo test --lib feed_briefing::tests::live_briefing_card -- --ignored --nocapture
    ///
    /// It builds the real prompt from the stored episodes, prints the minutes
    /// each one contributed, and asks the local model for the summary the card
    /// would show. Needs Ollama running with an installed prose model.
    #[test]
    #[ignore = "live: reads a copy of the app DB and asks Ollama for a summary"]
    fn live_briefing_card() {
        let (Ok(db), Ok(topic)) = (
            std::env::var("THEDOREY_LIVE_DB"),
            std::env::var("THEDOREY_LIVE_TOPIC"),
        ) else {
            eprintln!("set THEDOREY_LIVE_DB and THEDOREY_LIVE_TOPIC to run this");
            return;
        };
        let store = Store::open(Path::new(&db)).expect("open the database copy");
        let (category, episodes) = podcast_groups(&store, 1, 0)
            .into_iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(&topic))
            .expect("a topic with transcribed episodes");
        eprintln!("topic {category}: {} episode(s)", episodes.len());
        let material = CategoryMaterial {
            category: category.clone(),
            articles: Vec::new(),
            episodes,
        };
        let input = briefing_prompt(&category, &material, &HomeContext::default());
        eprintln!(
            "prompt: {} chars, {} episode source(s)",
            input.prompt.chars().count(),
            input.sources.len()
        );
        for episode in &material.episodes {
            let spans = input
                .sources
                .iter()
                .find(|source| source.episode_id == episode.episode_id)
                .and_then(|source| spans_label(&source.spans))
                .unwrap_or_else(|| "whole-episode sample".into());
            eprintln!(
                "  {} — {} — {}",
                episode.podcast_title, episode.title, spans
            );
        }
        for line in input.prompt.lines().take(16) {
            eprintln!("    {line}");
        }
        assert!(
            !input.sources.is_empty(),
            "no episode contributed a focused excerpt"
        );
        // The app's chosen model, or THEDOREY_LIVE_MODEL when the probe should
        // not load a multi-GB default.
        let model =
            std::env::var("THEDOREY_LIVE_MODEL").unwrap_or_else(|_| crate::ollama::default_model());
        eprintln!("model: {model}");
        let summary = crate::ollama::chat(BRIEFING_SYSTEM, &input.prompt, Some(&model))
            .expect("the model answered");
        eprintln!("\n--- card summary ---\n{summary}\n--- end ---");
        assert!(!summary.trim().is_empty());
    }
}
